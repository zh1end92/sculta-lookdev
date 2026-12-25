import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { inspectGlbFile, inspectGlbBuffer } from '../lib/glb-inspect.mjs';
import { generateRecipeFromGlb, validateRecipe } from '../lib/material-presets.mjs';
import { applyMetricBoxUVs } from '../lib/box-uv.mjs';
import { verifyMagicBytes } from '../lib/polyhaven.mjs';
import { fetchOidnWeights, sha256Hex, WEIGHT_SOURCES } from '../lib/oidn.mjs';
import { buildStaticBundle } from '../lib/builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(PKG_ROOT, '..');
const NOBITA_GLB = path.join(WORKSPACE_ROOT, 'dist', 'nobita.glb');
const STAGE_GLB = path.join(WORKSPACE_ROOT, 'dist', 'stage.glb');

/**
 * Builds a minimal valid binary glTF 2.0 (.glb) buffer in memory so every core
 * test runs on a fresh clone / CI without requiring external workspace models.
 */
function buildFixtureGlb({ materials = ['wall_stucco', 'roof_tile', 'truss', 'ceramic', 'cloth', 'hair'], withUV = false } = {}) {
  // Single right triangle per material (area = 2.0 m^2 each), offset in X
  const floatsPerMat = 3 * 3;
  const posArr = new Float32Array(materials.length * floatsPerMat);
  const uvArr = withUV ? new Float32Array(materials.length * 6) : null;
  for (let i = 0; i < materials.length; i++) {
    const x0 = i * 3;
    const base = i * floatsPerMat;
    // (x0, 0, 0), (x0 + 2, 0, 0), (x0, 2, 0) => area = 0.5 * 2 * 2 = 2.0
    posArr.set([x0, 0, 0, x0 + 2, 0, 0, x0, 2, 0], base);
    if (uvArr) uvArr.set([0, 0, 1, 0, 0, 1], i * 6);
  }
  const posBuf = Buffer.from(posArr.buffer);
  const uvBuf = uvArr ? Buffer.from(uvArr.buffer) : Buffer.alloc(0);
  const binRaw = Buffer.concat([posBuf, uvBuf]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);

  const bufferViews = [{ buffer: 0, byteOffset: 0, byteLength: posBuf.length }];
  if (withUV) bufferViews.push({ buffer: 0, byteOffset: posBuf.length, byteLength: uvBuf.length });

  const accessors = [];
  const primitives = [];
  for (let i = 0; i < materials.length; i++) {
    const posAccIdx = accessors.length;
    accessors.push({
      bufferView: 0,
      byteOffset: i * floatsPerMat * 4,
      componentType: 5126,
      count: 3,
      type: 'VEC3',
    });
    const attrs = { POSITION: posAccIdx };
    if (withUV) {
      const uvAccIdx = accessors.length;
      accessors.push({
        bufferView: 1,
        byteOffset: i * 6 * 4,
        componentType: 5126,
        count: 3,
        type: 'VEC2',
      });
      attrs.TEXCOORD_0 = uvAccIdx;
    }
    primitives.push({ attributes: attrs, material: i });
  }

  const gltf = {
    asset: { version: '2.0', generator: 'sculta-lookdev-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [0, 1, 0] }],
    meshes: [{ primitives }],
    materials: materials.map((name) => ({
      name,
      pbrMetallicRoughness: { baseColorFactor: [0.8, 0.75, 0.7, 1], roughnessFactor: 0.6, metallicFactor: 0.1 },
    })),
    buffers: [{ byteLength: binRaw.length }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLength);
  out.writeUInt32LE(0x46546c67, 0); // "glTF"
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // "JSON"
  jsonChunk.copy(out, 20);
  const binOff = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4); // "BIN\0"
  binChunk.copy(out, binOff + 8);
  return out;
}

test('inspectGlbBuffer and inspectGlbFile extract bbox, materials, areas, and UV state', async () => {
  const fixture = inspectGlbBuffer(buildFixtureGlb(), 'fixture.glb');
  assert.equal(fixture.totalTriangles, 6);
  assert.equal(fixture.materials.length, 6);
  assert.equal(fixture.hasAnyUV, false);
  // Translated by +1 in Y, height 2 => minY = 1, maxY = 3
  assert.ok(Math.abs(fixture.bbox.min[1] - 1) < 1e-5);
  assert.ok(Math.abs(fixture.bbox.max[1] - 3) < 1e-5);
  assert.ok(fixture.materials.every((m) => Math.abs(m.area - 2.0) < 1e-5 && m.triangles === 1));

  const textured = inspectGlbBuffer(buildFixtureGlb({ materials: ['wall'], withUV: true }), 'uv.glb');
  assert.equal(textured.hasAnyUV, true);
  assert.equal(textured.materials[0].hasUV, true);

  assert.throws(() => inspectGlbBuffer(Buffer.from('not-a-glb')), /valid binary GLB|too small/i);

  // Optional extra checks against real workspace Sculta models when present locally
  if (fs.existsSync(NOBITA_GLB)) {
    const nobita = await inspectGlbFile(NOBITA_GLB);
    assert.ok(nobita.totalTriangles > 5000);
    assert.ok(nobita.materials.length >= 20);
    assert.equal(nobita.hasAnyUV, false);
  }
  if (fs.existsSync(STAGE_GLB)) {
    const stage = await inspectGlbFile(STAGE_GLB);
    assert.ok(stage.totalTriangles > 10000);
    const stageMatNames = new Set(stage.materials.map((m) => m.name));
    assert.ok(stageMatNames.has('truss'));
    assert.ok(stageMatNames.has('brass'));
    assert.ok(stageMatNames.has('ceramic'));
  }
});

test('generateRecipeFromGlb maps semantic presets and explicitly reports unmatched materials', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-init-test-'));
  try {
    await fsp.mkdir(path.join(tmpRoot, 'dist'), { recursive: true });
    const glbPath = path.join(tmpRoot, 'dist', 'stage-fixture.glb');
    await fsp.writeFile(glbPath, buildFixtureGlb());
    const fixture = await inspectGlbFile(glbPath);

    const { recipe, matched, unmatched } = generateRecipeFromGlb(fixture, {
      modelUrl: '/dist/stage-fixture.glb',
      source: 'procedural',
    });

    assert.equal(recipe.model, '/dist/stage-fixture.glb');
    assert.equal(recipe.uvMode, 'auto');
    assert.ok(matched.some((m) => m.name === 'truss' && m.preset === 'metal'));
    assert.ok(matched.some((m) => m.name === 'ceramic' && m.preset === 'ceramic_clay'));
    assert.ok(matched.some((m) => m.name === 'cloth' && m.preset === 'cloth'));
    // 'hair' is intentionally outside architectural/mechanical presets -> must be reported, never silently hidden
    assert.ok(unmatched.some((u) => u.name === 'hair'));

    const validation = validateRecipe(recipe, { workspaceRoot: tmpRoot, glbInspection: fixture });
    assert.equal(validation.valid, true);
    assert.ok(validation.unmatchedInModel.some((u) => u.name === 'hair'));
    assert.ok(validation.warnings.length >= 1);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('validateRecipe catches schema errors, typos, and invalid uvMode', async () => {
  const fixture = inspectGlbBuffer(buildFixtureGlb(), 'fixture.glb');
  const badRecipe = {
    model: '/dist/fixture.glb',
    uvMode: 'invalid_mode',
    defaultEnvironment: 'missing_env',
    defaultCamera: 'hero',
    environments: { afternoon: {} },
    cameras: { hero: { position: [1, 2], target: [0, 0, 0] } },
    materials: { typo_wall_name: { tint: [1, 1, 1] } },
  };
  const res = validateRecipe(badRecipe, { workspaceRoot: WORKSPACE_ROOT, glbInspection: fixture });
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('uvMode')));
  assert.ok(res.errors.some((e) => e.includes('defaultEnvironment')));
  assert.ok(res.errors.some((e) => e.includes('position')));
  assert.ok(res.unusedInRecipe.includes('typo_wall_name'));
});

test('applyMetricBoxUVs honors auto, keep, and box modes with true metric scaling', () => {
  // 1) Untextured box -> auto projects metric UVs
  const geom1 = new THREE.BoxGeometry(2, 4, 2);
  geom1.deleteAttribute('uv');
  const mesh1 = new THREE.Mesh(geom1, new THREE.MeshStandardMaterial());
  const r1 = applyMetricBoxUVs(THREE, mesh1, 2.0, 0, 'auto');
  assert.equal(r1.modeApplied, 'box');
  const uv1 = mesh1.geometry.attributes.uv;
  assert.ok(uv1 && uv1.count === mesh1.geometry.attributes.position.count);
  let maxV = -Infinity, minV = Infinity;
  for (let i = 0; i < uv1.count; i++) {
    assert.ok(Number.isFinite(uv1.getX(i)) && Number.isFinite(uv1.getY(i)));
    maxV = Math.max(maxV, uv1.getY(i));
    minV = Math.min(minV, uv1.getY(i));
  }
  // 4m tall wall divided by 2.0m tileSizeMeters => span of 2.0 UV units
  assert.ok(Math.abs((maxV - minV) - 2.0) < 1e-4);

  // 2) Mesh that already has UVs -> auto preserves them
  const geom2 = new THREE.BoxGeometry(2, 2, 2);
  const origU0 = geom2.attributes.uv.getX(0);
  const mesh2 = new THREE.Mesh(geom2, new THREE.MeshStandardMaterial());
  const r2 = applyMetricBoxUVs(THREE, mesh2, 2.0, 0, 'auto');
  assert.equal(r2.modeApplied, 'kept');
  assert.equal(mesh2.geometry.attributes.uv.getX(0), origU0);

  // 3) uvMode = 'box' forces re-projection even when UVs exist
  const r3 = applyMetricBoxUVs(THREE, mesh2, 1.0, 0, 'box');
  assert.equal(r3.modeApplied, 'box');
});

test('verifyMagicBytes validates JPEG, PNG, and HDR headers and rejects corrupt data', () => {
  assert.equal(verifyMagicBytes(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]), '.jpg'), true);
  assert.equal(verifyMagicBytes(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]), '.png'), true);
  assert.equal(verifyMagicBytes(Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n'), '.hdr'), true);
  assert.equal(verifyMagicBytes(Buffer.from('<html>404 Not Found</html>'), '.jpg'), false);
  assert.equal(verifyMagicBytes(Buffer.from('version https://git-lfs.github.com/spec/v1'), '.hdr'), false);
});

test('fetchOidnWeights verifies SHA-256 on cached file and rejects tampered cache offline', async () => {
  const cachedPath = path.join(PKG_ROOT, 'cache', 'oidn', WEIGHT_SOURCES.balanced.file);
  if (fs.existsSync(cachedPath)) {
    const ok = await fetchOidnWeights(path.join(PKG_ROOT, 'cache'), 'balanced', { offline: true });
    assert.equal(ok.verified, true);
    assert.equal(ok.sha256, WEIGHT_SOURCES.balanced.sha256);
  }

  // Tampered file in isolated temp cache must fail offline SHA-256 verification
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-oidn-test-'));
  try {
    const fakeDir = path.join(tmpDir, 'oidn');
    await fsp.mkdir(fakeDir, { recursive: true });
    const fakeBuf = Buffer.alloc(150_000, 0x42);
    assert.notEqual(sha256Hex(fakeBuf), WEIGHT_SOURCES.balanced.sha256);
    await fsp.writeFile(path.join(fakeDir, WEIGHT_SOURCES.balanced.file), fakeBuf);
    await assert.rejects(
      () => fetchOidnWeights(tmpDir, 'balanced', { offline: true }),
      /SHA-256 mismatch/i,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildStaticBundle produces self-contained procedural static site offline', async (t) => {
  const oidnCached = path.join(PKG_ROOT, 'cache', 'oidn', WEIGHT_SOURCES.balanced.file);
  if (!fs.existsSync(oidnCached)) {
    t.skip('OIDN weights not cached locally; run `sculta-lookdev fetch` to enable offline bundle test');
    return;
  }

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-build-test-'));
  try {
    const distDir = path.join(tmpRoot, 'dist');
    const outDir = path.join(tmpRoot, 'deploy');
    await fsp.mkdir(distDir, { recursive: true });
    const glbPath = path.join(distDir, 'fixture.glb');
    await fsp.writeFile(glbPath, buildFixtureGlb({ materials: ['wall_stucco', 'roof_tile'] }));
    const inspected = await inspectGlbFile(glbPath);
    const { recipe } = generateRecipeFromGlb(inspected, { modelUrl: '/dist/fixture.glb', source: 'procedural' });
    const recipePath = path.join(tmpRoot, 'fixture.procedural.json');
    await fsp.writeFile(recipePath, JSON.stringify(recipe, null, 2));

    const stats = await buildStaticBundle({
      pkgRoot: PKG_ROOT,
      workspaceRoot: tmpRoot,
      recipePath,
      outDir,
      resolution: '1k',
      offline: true,
    });
    assert.ok(stats.fileCount > 100);
    assert.equal(stats.textureCount, 0);
    assert.equal(stats.hdriCount, 0);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, '.nojekyll')));
    assert.ok(fs.existsSync(path.join(outDir, 'recipe.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'fixture.glb')));
    assert.ok(fs.existsSync(path.join(outDir, 'assets', 'oidn', WEIGHT_SOURCES.balanced.file)));

    const builtRecipe = JSON.parse(await fsp.readFile(path.join(outDir, 'recipe.json'), 'utf8'));
    assert.equal(builtRecipe.model, './fixture.glb');
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('MCP stdio server responds to initialize, tools/list, lookdev_init, and lookdev_validate', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-mcp-test-'));
  const child = spawn(process.execPath, [path.join(PKG_ROOT, 'bin', 'mcp.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const distDir = path.join(tmpRoot, 'dist');
    await fsp.mkdir(distDir, { recursive: true });
    const glbPath = path.join(distDir, 'mcp-fixture.glb');
    const recipeOut = path.join(tmpRoot, 'mcp-fixture.procedural.json');
    await fsp.writeFile(glbPath, buildFixtureGlb({ materials: ['wall_stucco', 'roof_tile', 'hair'] }));

    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const waitCount = (n) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`MCP test timed out waiting for ${n} responses`)), 8000);
        const check = setInterval(() => {
          if (responses.length >= n) {
            clearInterval(check);
            clearTimeout(t);
            resolve();
          }
        }, 30);
      });

    const sendReq = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    sendReq({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'lookdev_init',
        arguments: {
          modelPath: glbPath,
          outPath: recipeOut,
          root: tmpRoot,
          source: 'procedural',
        },
      },
    });
    await waitCount(3);

    sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'lookdev_validate',
        arguments: {
          recipePath: recipeOut,
          root: tmpRoot,
          offline: false,
        },
      },
    });
    await waitCount(4);

    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'sculta-lookdev-mcp');

    assert.equal(responses[1].id, 2);
    const toolNames = responses[1].result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['lookdev_init', 'lookdev_validate', 'lookdev_fetch', 'lookdev_render', 'lookdev_build']);

    assert.equal(responses[2].id, 3);
    assert.equal(responses[2].result.isError, false);
    const initPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(initPayload.ok, true);
    assert.ok(initPayload.unmatched.some((u) => u.name === 'hair'));

    assert.equal(responses[3].id, 4);
    assert.equal(responses[3].result.isError, false);
    const valPayload = JSON.parse(responses[3].result.content[0].text);
    assert.equal(valPayload.ok, true);
    assert.ok(valPayload.unmatchedInModel.some((u) => u.name === 'hair'));
  } finally {
    child.kill();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
