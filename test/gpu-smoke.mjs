#!/usr/bin/env node
/**
 * Real-GPU end-to-end WebGPU smoke suite (requires local Chrome/Edge with WebGPU).
 * Exercises:
 *   1) Procedural + extra `lights` (`point` + `rect`) + `--res 1k` + OIDN denoiser
 *   2) Intentional OIDN failure fallback (missing weights -> denoise-error warning -> valid raw PNG)
 *   3) Poly Haven 1K `--res 1k` render (when local cache-1k + OIDN cache are present)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRender } from '../lib/commands.mjs';
import { verifyMagicBytes } from '../lib/polyhaven.mjs';
import { WEIGHT_SOURCES } from '../lib/oidn.mjs';
import { getAssetCacheDir, getOidnCacheDir } from '../lib/cache-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

function buildTinyBoxGlb() {
  // Unit cube resting at y=0..2 with two unnamed glTF materials (material_0 & material_1)
  // to verify the unified unnamed-material identity contract on real WebGPU too.
  const pos = new Float32Array([
    // Front face (z=1) -> material_0
    -1, 0, 1, 1, 0, 1, 1, 2, 1, -1, 0, 1, 1, 2, 1, -1, 2, 1,
    // Top face (y=2) -> material_1
    -1, 2, 1, 1, 2, 1, 1, 2, -1, -1, 2, 1, 1, 2, -1, -1, 2, -1,
  ]);
  const binRaw = Buffer.from(pos.buffer);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const gltf = {
    asset: { version: '2.0', generator: 'gpu-smoke' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        name: 'SmokeCube',
        primitives: [
          { attributes: { POSITION: 0 }, material: 0 },
          { attributes: { POSITION: 1 }, material: 1 },
        ],
      },
    ],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [0.8, 0.7, 0.6, 1] } },
      { pbrMetallicRoughness: { baseColorFactor: [0.6, 0.25, 0.2, 1] } },
    ],
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binRaw.length }],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 0, byteOffset: 72, componentType: 5126, count: 6, type: 'VEC3' },
    ],
  };
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  const off = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, off);
  out.writeUInt32LE(0x004e4942, off + 4);
  binChunk.copy(out, off + 8);
  return out;
}

async function assertValidPng(filePath) {
  const buf = await fsp.readFile(filePath);
  assert.ok(buf.length > 2000, `Expected non-trivial PNG at ${filePath}, got ${buf.length} bytes`);
  assert.equal(verifyMagicBytes(buf, '.png'), true, `Invalid PNG header at ${filePath}`);
  return buf.length;
}

async function main() {
  const oidnPath = path.join(getOidnCacheDir(PKG_ROOT), 'oidn', WEIGHT_SOURCES.balanced.file);
  if (!fs.existsSync(oidnPath)) {
    throw new Error(`Missing OIDN cache at ${oidnPath}. Run "node bin/cli.mjs fetch recipes/nobita.lookdev.json" first.`);
  }

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-gpu-smoke-'));
  try {
    const glbPath = path.join(tmpRoot, 'smoke.glb');
    await fsp.writeFile(glbPath, buildTinyBoxGlb());

    const baseRecipe = {
      name: 'GPU Smoke Scene',
      model: '/smoke.glb',
      defaultEnvironment: 'afternoon',
      defaultCamera: 'hero',
      render: {
        maxBounces: 2,
        targetSamples: 4,
        denoise: true,
        oidnWeights: WEIGHT_SOURCES.balanced.file,
        proceduralSize: 128,
        exposure: 1.0,
        groundBackdrop: { enabled: true, size: 20, y: -0.01, color: [0.5, 0.5, 0.5], roughness: 0.9 },
      },
      environments: {
        afternoon: {
          label: 'Day',
          proceduralSky: { sunElevationDeg: 40, sunAzimuthDeg: 35, cloudCover: 0.2, sunRadiance: 40, skyRadiance: 1.2 },
          intensity: 1.0,
          exposure: 1.0,
        },
      },
      cameras: {
        hero: { label: 'Hero', position: [4, 3, 5], target: [0, 1, 0], fov: 40, fStop: 8, focusDistance: 6 },
      },
      lights: [
        { type: 'point', position: [2, 2.5, 2], color: [1, 0.9, 0.7], intensity: 12, distance: 10, decay: 2 },
        { type: 'rect', position: [-2, 2.5, 2], target: [0, 1, 0], color: [0.8, 0.9, 1.0], intensity: 6, width: 1.2, height: 1.2, visibleToCameraRays: false },
      ],
      materials: {
        material_0: { procedural: { type: 'stucco', baseColor: [0.8, 0.75, 0.7] }, tileSizeMeters: 1.0 },
        material_1: { procedural: { type: 'terracotta_tile', baseColor: [0.7, 0.3, 0.2] }, tileSizeMeters: 1.0 },
      },
    };

    // Case 1: --res 1k + unnamed materials (material_0 / material_1) + lights + OIDN enabled
    console.log('[gpu-smoke] 1/3 Rendering procedural + lights + unnamed materials + --res 1k + OIDN...');
    const r1Path = path.join(tmpRoot, 'recipe-lights.json');
    const out1 = path.join(tmpRoot, 'out1.png');
    await fsp.writeFile(r1Path, JSON.stringify(baseRecipe, null, 2));
    const res1 = await runRender({
      recipePath: r1Path,
      root: tmpRoot,
      outPath: out1,
      resolution: '1k',
      width: 320,
      height: 240,
      samples: 4,
      denoise: true,
    });
    const bytes1 = await assertValidPng(out1);
    assert.deepEqual(res1.warnings, [], `Expected 0 warnings (unnamed materials & 1k OIDN must succeed), got: ${JSON.stringify(res1.warnings)}`);
    console.log(`  PASS (${res1.durationSec}s, ${bytes1} B, warnings=0)`);

    // Case 2: Intentional OIDN missing weights -> must log denoise fallback warning AND still produce valid raw PNG
    console.log('[gpu-smoke] 2/3 Verifying OIDN failure auto-fallback to raw render...');
    const badOidnRecipe = structuredClone(baseRecipe);
    badOidnRecipe.render.oidnWeights = 'intentionally_missing_weights.tza';
    const r2Path = path.join(tmpRoot, 'recipe-bad-oidn.json');
    const out2 = path.join(tmpRoot, 'out2.png');
    await fsp.writeFile(r2Path, JSON.stringify(badOidnRecipe, null, 2));
    const res2 = await runRender({
      recipePath: r2Path,
      root: tmpRoot,
      outPath: out2,
      width: 320,
      height: 240,
      samples: 4,
      denoise: true,
    });
    const bytes2 = await assertValidPng(out2);
    assert.ok(
      res2.warnings.some((w) => /denoise fallback/i.test(w)),
      `Expected denoise fallback warning, got: ${JSON.stringify(res2.warnings)}`,
    );
    console.log(`  PASS (${res2.durationSec}s, ${bytes2} B, fallback warning captured)`);

    // Case 3: Real Poly Haven 1K render with OIDN enabled (if cache-1k exists locally)
    const cache1kIndex = path.join(getAssetCacheDir(PKG_ROOT, '1k'), 'resolved-assets.json');
    if (fs.existsSync(cache1kIndex)) {
      console.log('[gpu-smoke] 3/3 Rendering nobita.lookdev.json with --res 1k + OIDN...');
      const out3 = path.join(tmpRoot, 'out3.png');
      const res3 = await runRender({
        recipePath: path.join(PKG_ROOT, 'recipes', 'nobita.lookdev.json'),
        root: PKG_ROOT,
        outPath: out3,
        resolution: '1k',
        width: 480,
        height: 340,
        samples: 4,
        denoise: true,
      });
      const bytes3 = await assertValidPng(out3);
      assert.deepEqual(res3.warnings, [], `Expected 0 warnings on 1k Poly Haven render, got: ${JSON.stringify(res3.warnings)}`);
      console.log(`  PASS (${res3.durationSec}s, ${bytes3} B, warnings=0)`);
    } else {
      console.log('[gpu-smoke] 3/3 Skipped Poly Haven 1K check (run `node bin/cli.mjs fetch recipes/nobita.lookdev.json --res 1k` to enable)');
    }

    console.log('[gpu-smoke] ALL GPU SMOKE CHECKS PASSED');
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[gpu-smoke] FAILED:', err);
  process.exit(1);
});
