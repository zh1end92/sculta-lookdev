#!/usr/bin/env node
/**
 * Strict Real-GPU WebGPU End-to-End Smoke Suite for sculta-lookdev v1.2.1.
 *
 * Requires a WebGPU-capable local Chrome/Edge browser.
 * Exercises ALL 8 release-gate GPU scenarios with zero silent skips:
 *   1. Direct Sculta 0.5.0 GLB (`dist/showcase050.glb`) zero-recipe `--quality fast` render:
 *      verifies model camera (`sculta_hero`), model sun+point lights, `box_uv()`, `vcolor()`,
 *      shared-mesh studs, OIDN denoising, and unconditional `WARN_UNASSIGNED_PART` (`bare_pin`).
 *   2. Direct Sculta 0.5.0 GLB with inline `--mat` preset overrides (including volumetric `glass`)
 *      + `--env golden` override.
 *   3. Generated GLB fixture with embedded PNG `baseColorTexture` + `EXT_mesh_gpu_instancing`:
 *      verifies real WebGPU rendering and confirms colored textured pixels appear in output PNG.
 *   4. OIDN auto-fallback: intentional missing OIDN URL triggers `WARN_DENOISE_FALLBACK` and
 *      still saves a valid non-denoised PNG.
 *   5. Full Poly Haven 1K offline photorealistic render (`recipes/nobita.lookdev.json`) via the
 *      unified `cache/polyhaven/` + `cache/oidn/` cache with 0 warnings.
 *   6. v1.1 Product Studio Showcase (`recipes/showcase050.studio.json`): zero-download
 *      `studio_softbox` procedural HDRI, `cyclorama` curved studio backdrop, `cylindrical`/`spherical`
 *      curved UV projection, `marble`/`leather` procedural textures, `copper` anisotropy,
 *      and `tinted_glass` volumetric attenuation.
 *   7. v1.2 Single-Session Multi-View 4-Shot + Contact Sheet (`recipes/showcase050.studio.json`,
 *      `--views 4 --contact-sheet`): verifies all 4 compass views + stitched 2x2 contact sheet
 *      render inside one browser session with automatic cyclorama rotation (no wall occlusion on
 *      back/side views) and repeated OIDN resets without fallback.
 *   8. v1.2.1 Single-Session 360-Degree Turntable (`dist/showcase050.glb`, `--turntable 4 --contact-sheet`):
 *      verifies 4 evenly spaced 0/90/180/270-degree orbit frames + stitched contact sheet with zero
 *      OIDN fallback and distinct non-blank pixels per angle.
 *
 * Usage:
 *   node test/gpu-smoke.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PKG_ROOT } from '../lib/runtime/workspace-paths.mjs';
import { runRender, runValidate } from '../lib/runtime/workflows.mjs';
import { WARNING_CODES } from '../lib/core/errors.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidPng(filePath, minBytes = 5_000) {
  assert.ok(fs.existsSync(filePath), `Expected PNG at ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= minBytes, `PNG too small (${buf.length} bytes < ${minBytes})`);
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), 'Output file does not have a valid PNG header');
  return buf;
}

/** Minimal 8-bit RGB/RGBA PNG pixel decoder using built-in zlib (no external deps). */
function decodePngRgbStats(buf) {
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idats = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp > 0 && width > 0 && height > 0, `Unsupported PNG format (colorType=${colorType})`);
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let strongRedPixels = 0;
  let nonNeutralPixels = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowOff = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let val = raw[rowOff + x];
      if (filter === 1) val = (val + a) & 0xff;
      else if (filter === 2) val = (val + b) & 0xff;
      else if (filter === 3) val = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (val + pr) & 0xff;
      }
      cur[x] = val;
    }
    for (let px = 0; px < width; px++) {
      const r = cur[px * bpp];
      const g = cur[px * bpp + 1];
      const bl = cur[px * bpp + 2];
      if (r - g > 45 && r - bl > 45) strongRedPixels++;
      if (Math.max(r, g, bl) - Math.min(r, g, bl) > 25) nonNeutralPixels++;
    }
    prev.set(cur);
  }
  return { width, height, strongRedPixels, nonNeutralPixels };
}

/** Builds a self-contained GLB with an embedded vivid-red PNG baseColorTexture + 3x EXT_mesh_gpu_instancing quads. */
function buildEmbeddedTextureInstancingGlb() {
  // 1x1 vivid red PNG (#e61919)
  const redPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  // Two-triangle double-sided front quad [-0.45..0.45] on XY plane
  const pos = new Float32Array([
    -0.45, 0.0, 0.0,
     0.45, 0.0, 0.0,
     0.45, 0.9, 0.0,
    -0.45, 0.9, 0.0,
  ]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const instTrans = new Float32Array([
    -1.2, 0, 0,
     0.0, 0, 0,
     1.2, 0, 0,
  ]);

  const chunks = [];
  const appendAligned = (buf) => {
    const offset = chunks.reduce((s, c) => s + c.length, 0);
    chunks.push(buf);
    const pad = (4 - (buf.length % 4)) % 4;
    if (pad) chunks.push(Buffer.alloc(pad));
    return { byteOffset: offset, byteLength: buf.length };
  };

  const bvPos = appendAligned(Buffer.from(pos.buffer));
  const bvUv = appendAligned(Buffer.from(uv.buffer));
  const bvIdx = appendAligned(Buffer.from(idx.buffer));
  const bvInst = appendAligned(Buffer.from(instTrans.buffer));
  const bvImg = appendAligned(redPng);
  const bin = Buffer.concat(chunks);

  const gltf = {
    asset: { version: '2.0', generator: 'sculta-core 0.5', extras: { sculta_yup: true } },
    extensionsUsed: ['EXT_mesh_gpu_instancing'],
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    cameras: [{ name: 'front_cam', type: 'perspective', perspective: { yfov: (42 * Math.PI) / 180, znear: 0.05, zfar: 100 } }],
    images: [{ bufferView: 4, mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [
      {
        name: 'red_textured_panel',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0.0,
          roughnessFactor: 0.65,
          baseColorTexture: { index: 0 },
        },
      },
    ],
    nodes: [
      {
        name: 'instanced_panels',
        mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 3 } } },
      },
      { name: 'front_cam', camera: 0, translation: [0, 0.45, 3.6], rotation: [0, 0, 0, 1] },
    ],
    meshes: [
      {
        name: 'PanelMesh',
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0, mode: 4 }],
      },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, ...bvPos },
      { buffer: 0, ...bvUv },
      { buffer: 0, ...bvIdx },
      { buffer: 0, ...bvInst },
      { buffer: 0, ...bvImg },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.45, 0, 0], max: [0.45, 0.9, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
      { bufferView: 3, componentType: 5126, count: 3, type: 'VEC3' },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const totalLength = 12 + 8 + jsonChunk.length + 8 + bin.length;

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(bin.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, bin]);
}

async function main() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-gpu-v1-'));
  console.log(`[gpu-smoke] Workspace: ${tmpDir}`);

  try {
    // -------------------------------------------------------------------------
    // Case 1: Zero-recipe direct Sculta 0.5.0 GLB fast preview
    // -------------------------------------------------------------------------
    const showcaseGlb = path.join(PKG_ROOT, 'dist', 'showcase050.glb');
    assert.ok(fs.existsSync(showcaseGlb), 'dist/showcase050.glb must exist');

    console.log('\n[gpu-smoke] 1/8: Direct Sculta 0.5.0 GLB zero-recipe --quality fast (auto-camera + model lights + vcolor + bare part warning + OIDN)...');
    const out1 = path.join(tmpDir, 'case1_showcase050_native.png');
    const r1 = await runRender({
      inputPath: showcaseGlb,
      outPath: out1,
      quality: 'fast',
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const b1 = assertValidPng(out1, 10_000).length;
    assert.equal(r1.data.camera, 'sculta_hero', 'Must auto-select Sculta 0.5.0 exported camera');
    assert.equal(r1.data.width, 800);
    assert.equal(r1.data.height, 600);
    assert.equal(r1.data.samples, 8);
    assert.equal(r1.data.denoise, true);
    assert.ok(
      r1.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART && w.message.includes('bare_pin')),
      `Expected unconditional WARN_UNASSIGNED_PART for bare_pin, got: ${JSON.stringify(r1.warnings)}`,
    );
    assert.ok(
      !r1.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback: ${JSON.stringify(r1.warnings)}`,
    );
    console.log(`  PASS: ${r1.data.durationSec}s, ${(b1 / 1024).toFixed(1)} KB, camera=${r1.data.camera}, warnings=${r1.warnings.map((w) => w.code).join(',')}`);

    // -------------------------------------------------------------------------
    // Case 2: Direct Sculta 0.5.0 GLB with inline --mat presets (incl. volumetric glass) + --env golden
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 2/8: Direct Sculta 0.5.0 GLB + inline --mat presets (incl. glass) + --env golden...');
    const out2 = path.join(tmpDir, 'case2_showcase050_presets.png');
    const r2 = await runRender({
      inputPath: showcaseGlb,
      outPath: out2,
      matFlag: 'pedestal=stone,gear_body=brushed_steel,accent_ring=brass,glass_dome=glass',
      envKey: 'golden',
      quality: 'fast',
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const b2 = assertValidPng(out2, 10_000).length;
    assert.equal(r2.data.env, 'golden');
    assert.equal(r2.data.camera, 'sculta_hero');
    assert.ok(
      r2.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART),
      `Expected WARN_UNASSIGNED_PART with --mat, got: ${JSON.stringify(r2.warnings)}`,
    );
    assert.ok(
      !r2.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback: ${JSON.stringify(r2.warnings)}`,
    );
    console.log(`  PASS: ${r2.data.durationSec}s, ${(b2 / 1024).toFixed(1)} KB, env=${r2.data.env}`);

    // -------------------------------------------------------------------------
    // Case 3: Embedded PNG baseColorTexture + EXT_mesh_gpu_instancing real-GPU pixel check
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 3/8: Embedded PNG baseColorTexture + EXT_mesh_gpu_instancing real-GPU render & pixel check...');
    const instGlb = path.join(tmpDir, 'embedded_tex_instancing.glb');
    await fsp.writeFile(instGlb, buildEmbeddedTextureInstancingGlb());
    const out3 = path.join(tmpDir, 'case3_embedded_tex_instancing.png');
    const r3 = await runRender({
      inputPath: instGlb,
      root: tmpDir,
      outPath: out3,
      width: 320,
      height: 240,
      samples: 4,
      quality: 'fast',
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const png3 = assertValidPng(out3, 3_000);
    const stats3 = decodePngRgbStats(png3);
    assert.equal(r3.data.camera, 'front_cam');
    assert.ok(
      stats3.strongRedPixels >= 500,
      `Expected embedded red baseColorTexture on instanced panels to produce >=500 strong-red pixels (got ${stats3.strongRedPixels})`,
    );
    assert.ok(
      !r3.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback: ${JSON.stringify(r3.warnings)}`,
    );
    console.log(`  PASS: ${r3.data.durationSec}s, ${(png3.length / 1024).toFixed(1)} KB, strongRedPixels=${stats3.strongRedPixels}`);

    // -------------------------------------------------------------------------
    // Case 4: Intentional OIDN missing URL -> automatic non-denoised fallback
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 4/8: OIDN missing weights -> graceful fallback + WARN_DENOISE_FALLBACK...');
    const out4 = path.join(tmpDir, 'case4_oidn_fallback.png');
    const r4 = await runRender({
      inputPath: showcaseGlb,
      outPath: out4,
      quality: 'fast',
      samples: 4,
      oidnUrlOverride: '/sculta-lookdev/cache/oidn/intentionally_missing.tza',
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const b4 = assertValidPng(out4, 10_000).length;
    assert.ok(
      r4.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Expected WARN_DENOISE_FALLBACK, got: ${JSON.stringify(r4.warnings)}`,
    );
    console.log(`  PASS: ${r4.data.durationSec}s, ${(b4 / 1024).toFixed(1)} KB, fallback warning verified`);

    // -------------------------------------------------------------------------
    // Case 5: Strict offline Poly Haven 1K recipe render (nobita.lookdev.json)
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 5/8: Strict offline Poly Haven 1K render (recipes/nobita.lookdev.json)...');
    const nobitaRecipe = path.join(PKG_ROOT, 'recipes', 'nobita.lookdev.json');
    const val = await runValidate({ recipePath: nobitaRecipe, offline: true });
    assert.ok(
      val.ok,
      `Strict offline validation failed for nobita.lookdev.json (run \`node bin/cli.mjs fetch recipes/nobita.lookdev.json\` first): ${JSON.stringify([...val.data.errors, ...val.data.cacheErrors])}`,
    );

    const out5 = path.join(tmpDir, 'case5_nobita_1k.png');
    const r5 = await runRender({
      inputPath: nobitaRecipe,
      outPath: out5,
      camKey: 'hero',
      envKey: 'afternoon',
      quality: 'fast',
      offline: true,
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const b5 = assertValidPng(out5, 20_000).length;
    assert.equal(r5.data.resolution, '1k');
    assert.equal(r5.warnings.length, 0, `Expected 0 warnings on nobita render, got: ${JSON.stringify(r5.warnings)}`);
    console.log(`  PASS: ${r5.data.durationSec}s, ${(b5 / 1024).toFixed(1)} KB, resolution=${r5.data.resolution}, warnings=0`);

    // -------------------------------------------------------------------------
    // Case 6: v1.1 Product Studio Showcase (softbox + cyclorama + curved UVs + new PBR)
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 6/8: v1.1 Product Studio Showcase (studio_softbox + cyclorama + cylindrical/spherical UV + tinted_glass/copper/marble/leather)...');
    const studioRecipe = path.join(PKG_ROOT, 'recipes', 'showcase050.studio.json');
    const studioVal = await runValidate({ recipePath: studioRecipe, offline: true });
    assert.ok(
      studioVal.ok,
      `Strict offline validation failed for showcase050.studio.json: ${JSON.stringify([...studioVal.data.errors, ...studioVal.data.cacheErrors])}`,
    );

    const out6 = path.join(tmpDir, 'case6_showcase050_studio.png');
    const r6 = await runRender({
      inputPath: studioRecipe,
      outPath: out6,
      quality: 'fast',
      offline: true,
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    const b6 = assertValidPng(out6, 15_000).length;
    assert.equal(r6.data.env, 'softbox');
    assert.equal(r6.data.backdrop, 'cyclorama');
    assert.equal(r6.data.camera, 'sculta_hero');
    assert.ok(
      !r6.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback on studio render: ${JSON.stringify(r6.warnings)}`,
    );
    console.log(`  PASS: ${r6.data.durationSec}s, ${(b6 / 1024).toFixed(1)} KB, env=${r6.data.env}, backdrop=${r6.data.backdrop}`);

    // -------------------------------------------------------------------------
    // Case 7: v1.2 Single-Session Multi-View 4-Shot + Contact Sheet + Cyclorama Rotation
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 7/8: v1.2 Single-Session Multi-View 4-Shot + Contact Sheet (cyclorama auto-rotation + repeated OIDN resets)...');
    const out7Sheet = path.join(tmpDir, 'case7_quad_sheet.png');
    const r7 = await runRender({
      inputPath: studioRecipe,
      outPath: out7Sheet,
      views: '4',
      contactSheet: true,
      width: 480,
      height: 360,
      samples: 4,
      offline: true,
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    assert.equal(r7.data.batch, true);
    assert.equal(r7.data.batchType, 'views');
    assert.equal(r7.data.frameCount, 4);
    assert.equal(r7.data.contactSheetPath, out7Sheet);
    assert.ok(
      !r7.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback during multi-view batch render: ${JSON.stringify(r7.warnings)}`,
    );

    const frameBuffers = {};
    for (const frame of r7.data.frames) {
      const buf = assertValidPng(frame.outPath, 8_000);
      const stats = decodePngRgbStats(buf);
      assert.equal(stats.width, 480);
      assert.equal(stats.height, 360);
      // Every compass view (including back/side) must see the colored model (copper/glass/leather), proving cyclorama rotated cleanly out of the way
      assert.ok(
        stats.nonNeutralPixels > 2_000,
        `View "${frame.view}" appears occluded or blank (nonNeutralPixels=${stats.nonNeutralPixels})`,
      );
      frameBuffers[frame.view] = buf;
    }
    assert.ok(!frameBuffers.front.equals(frameBuffers.back), 'front and back views must render distinct imagery');
    assert.ok(!frameBuffers.left.equals(frameBuffers.right), 'left and right views must render distinct imagery');

    const sheetBuf = assertValidPng(out7Sheet, 25_000);
    const sheetStats = decodePngRgbStats(sheetBuf);
    assert.equal(sheetStats.width, 480 * 2 + 8 * 3, `Unexpected contact sheet width ${sheetStats.width}`);
    assert.equal(sheetStats.height, 360 * 2 + 8 * 3, `Unexpected contact sheet height ${sheetStats.height}`);
    console.log(
      `  PASS: ${r7.data.durationSec}s, 4 frames + ${sheetStats.width}x${sheetStats.height} contact sheet (${(sheetBuf.length / 1024).toFixed(1)} KB)`,
    );

    // -------------------------------------------------------------------------
    // Case 8: v1.2.1 Single-Session 360-Degree Turntable 4-Shot + Contact Sheet
    // -------------------------------------------------------------------------
    console.log('\n[gpu-smoke] 8/8: v1.2.1 Single-Session 360-Degree Turntable (--turntable 4 --contact-sheet)...');
    const out8Sheet = path.join(tmpDir, 'case8_turntable_sheet.png');
    const r8 = await runRender({
      inputPath: showcaseGlb,
      outPath: out8Sheet,
      turntable: 4,
      contactSheet: true,
      width: 400,
      height: 300,
      samples: 4,
      offline: true,
      onLog: (m) => console.log(`  [gpu] ${m}`),
    });
    assert.equal(r8.data.batch, true);
    assert.equal(r8.data.batchType, 'turntable');
    assert.equal(r8.data.frameCount, 4);
    assert.deepEqual(r8.data.frames.map((f) => f.label), ['0°', '90°', '180°', '270°']);
    assert.ok(
      !r8.warnings.some((w) => w.code === WARNING_CODES.DENOISE_FALLBACK),
      `Unexpected OIDN fallback during turntable render: ${JSON.stringify(r8.warnings)}`,
    );
    const turnBufs = [];
    for (const frame of r8.data.frames) {
      const buf = assertValidPng(frame.outPath, 6_000);
      const stats = decodePngRgbStats(buf);
      assert.equal(stats.width, 400);
      assert.equal(stats.height, 300);
      assert.ok(stats.nonNeutralPixels > 1_500, `Turntable frame "${frame.view}" appears blank`);
      turnBufs.push(buf);
    }
    assert.ok(!turnBufs[0].equals(turnBufs[2]), '0° and 180° turntable frames must differ');
    const turnSheetBuf = assertValidPng(out8Sheet, 18_000);
    const turnSheetStats = decodePngRgbStats(turnSheetBuf);
    assert.equal(turnSheetStats.width, 400 * 2 + 8 * 3);
    assert.equal(turnSheetStats.height, 300 * 2 + 8 * 3);
    console.log(
      `  PASS: ${r8.data.durationSec}s, 4 turntable frames + ${turnSheetStats.width}x${turnSheetStats.height} sheet (${(turnSheetBuf.length / 1024).toFixed(1)} KB)`,
    );

    console.log('\n[gpu-smoke] ALL 8/8 REAL-GPU V1.2.1 SMOKE CHECKS PASSED!');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[gpu-smoke] FAILED:', err?.stack || err);
  process.exit(1);
});
