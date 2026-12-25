import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import { inspectGlbFile, inspectGlbBuffer } from '../lib/glb-inspect.mjs';
import { resolveLoadedMeshMaterialKey, resolveOidnWeightSpec } from '../lib/constants.mjs';
import { matchMaterialPreset, generateRecipeFromGlb } from '../lib/material-presets.mjs';
import { validateRecipe } from '../lib/recipe-validate.mjs';
import { applyMetricBoxUVs } from '../lib/box-uv.mjs';
import { verifyMagicBytes, fetchTextureAsset, fetchHdriAsset, resolveRecipeAssets } from '../lib/polyhaven.mjs';
import { fetchOidnWeights, sha256Hex, WEIGHT_SOURCES } from '../lib/oidn.mjs';
import { buildStaticBundle } from '../lib/builder.mjs';
import { toWorkspaceUrlPath, isInsideDir, runServe } from '../lib/commands.mjs';
import {
  DEFAULT_BUILD_RESOLUTION,
  getEffectiveResolution,
  getAssetCacheDir,
  getAssetCacheUrl,
  getOidnBaseUrl,
  getOidnProfileForRecipe,
} from '../lib/cache-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const NOBITA_GLB = path.join(PKG_ROOT, 'dist', 'nobita.glb');
const STAGE_GLB = path.join(PKG_ROOT, 'dist', 'stage.glb');

/** Builds a minimal valid binary glTF 2.0 (.glb) buffer in memory for deterministic tests. */
function packGlb(gltf, binRaw = Buffer.alloc(0)) {
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLength);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  const binOff = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4);
  binChunk.copy(out, binOff + 8);
  return out;
}

function buildFixtureGlb({ materials = ['wall_stucco', 'roof_tile', 'truss', 'ceramic', 'cloth', 'hair'], withUV = false } = {}) {
  const floatsPerMat = 9;
  const posArr = new Float32Array(materials.length * floatsPerMat);
  const uvArr = withUV ? new Float32Array(materials.length * 6) : null;
  for (let i = 0; i < materials.length; i++) {
    const x0 = i * 3;
    posArr.set([x0, 0, 0, x0 + 2, 0, 0, x0, 2, 0], i * floatsPerMat);
    if (uvArr) uvArr.set([0, 0, 1, 0, 0, 1], i * 6);
  }
  const posBuf = Buffer.from(posArr.buffer);
  const uvBuf = uvArr ? Buffer.from(uvArr.buffer) : Buffer.alloc(0);
  const binRaw = Buffer.concat([posBuf, uvBuf]);

  const bufferViews = [{ buffer: 0, byteOffset: 0, byteLength: posBuf.length }];
  if (withUV) bufferViews.push({ buffer: 0, byteOffset: posBuf.length, byteLength: uvBuf.length });

  const accessors = [];
  const primitives = [];
  for (let i = 0; i < materials.length; i++) {
    const posAccIdx = accessors.length;
    accessors.push({ bufferView: 0, byteOffset: i * floatsPerMat * 4, componentType: 5126, count: 3, type: 'VEC3' });
    const attrs = { POSITION: posAccIdx };
    if (withUV) {
      const uvAccIdx = accessors.length;
      accessors.push({ bufferView: 1, byteOffset: i * 6 * 4, componentType: 5126, count: 3, type: 'VEC2' });
      attrs.TEXCOORD_0 = uvAccIdx;
    }
    primitives.push({ attributes: attrs, material: i });
  }

  return packGlb(
    {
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
    },
    binRaw,
  );
}

test('inspectGlbBuffer supports TRIANGLES, TRIANGLE_STRIP, TRIANGLE_FAN, unnamed materials, glTF defaults, and rejects compressed GLBs', async () => {
  // 1) Standard TRIANGLES + transform + UV presence
  const fixture = inspectGlbBuffer(buildFixtureGlb(), 'fixture.glb');
  assert.equal(fixture.totalTriangles, 6);
  assert.equal(fixture.materials.length, 6);
  assert.equal(fixture.hasAnyUV, false);
  assert.ok(Math.abs(fixture.bbox.min[1] - 1) < 1e-5);
  assert.ok(Math.abs(fixture.bbox.max[1] - 3) < 1e-5);
  assert.ok(fixture.materials.every((m) => Math.abs(m.area - 2.0) < 1e-5 && m.triangles === 1));

  // 2) TRIANGLE_STRIP (mode 5): 4 vertices forming a 2x2 quad (2 tris, area = 4.0)
  const stripPos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 2, 2, 0]);
  const stripBuf = packGlb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ name: 'Quad', primitives: [{ attributes: { POSITION: 0 }, mode: 5, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: {} }], // omit factors -> must follow glTF 2.0 defaults (1, 1, 1)
      buffers: [{ byteLength: stripPos.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: stripPos.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }],
    },
    Buffer.from(stripPos.buffer),
  );
  const stripRes = inspectGlbBuffer(stripBuf, 'strip.glb');
  assert.equal(stripRes.totalTriangles, 2);
  assert.ok(Math.abs(stripRes.materials[0].area - 4.0) < 1e-5);
  assert.deepEqual(stripRes.materials[0].baseColor, [1, 1, 1]);
  assert.equal(stripRes.materials[0].metallic, 1);
  assert.equal(stripRes.materials[0].roughness, 1);

  // 3) TRIANGLE_FAN (mode 6): 4 vertices forming a 2x2 quad (2 tris, area = 4.0)
  const fanPos = new Float32Array([0, 0, 0, 2, 0, 0, 2, 2, 0, 0, 2, 0]);
  const fanBuf = packGlb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ name: 'FanQuad', primitives: [{ attributes: { POSITION: 0 }, mode: 6, material: 0 }] }],
      materials: [{ name: 'fan_mat' }],
      buffers: [{ byteLength: fanPos.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: fanPos.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }],
    },
    Buffer.from(fanPos.buffer),
  );
  const fanRes = inspectGlbBuffer(fanBuf, 'fan.glb');
  assert.equal(fanRes.totalTriangles, 2);
  assert.ok(Math.abs(fanRes.materials[0].area - 4.0) < 1e-5);

  // 4) Unnamed material[0] + explicit material[1].name = "material_0" must NEVER collide
  const twoMatPos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 3, 0, 0, 5, 0, 0, 3, 2, 0]);
  const twoMatBuf = packGlb(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          name: 'SharedMesh',
          primitives: [
            { attributes: { POSITION: 0 }, material: 0 },
            { attributes: { POSITION: 1 }, material: 1 },
          ],
        },
      ],
      materials: [
        { pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } },
        { name: 'material_0', pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] } },
      ],
      buffers: [{ byteLength: twoMatPos.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: twoMatPos.byteLength }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [2, 2, 0] },
        { bufferView: 0, byteOffset: 36, componentType: 5126, count: 3, type: 'VEC3', min: [3, 0, 0], max: [5, 2, 0] },
      ],
    },
    Buffer.from(twoMatPos.buffer),
  );
  const twoMatRes = inspectGlbBuffer(twoMatBuf, 'unnamed.glb');
  assert.equal(twoMatRes.materials.length, 2);
  assert.deepEqual(
    twoMatRes.materials.map((m) => m.name).sort(),
    ['@mat:0', 'material_0'],
  );
  assert.ok(twoMatRes.materials.every((m) => Math.abs(m.area - 2.0) < 1e-5));

  const loader = new GLTFLoader();
  const parseWithThree = async (buf) => {
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const gltf = await new Promise((resolve, reject) => loader.parse(ab, '', resolve, reject));
    const keys = [];
    gltf.scene.traverse((obj) => {
      if (obj.isMesh) keys.push(resolveLoadedMeshMaterialKey(obj, gltf.parser));
    });
    return keys.sort();
  };
  assert.deepEqual(await parseWithThree(twoMatBuf), ['@mat:0', 'material_0']);

  // 4b) Unassigned primitives (no `material` field) on BOTH fully unnamed node/mesh AND "House Node.001"
  const unassignedPos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]);
  const makeUnassignedGlb = (nodeName) =>
    packGlb(
      {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [nodeName ? { name: nodeName, mesh: 0 } : { mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        buffers: [{ byteLength: unassignedPos.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: unassignedPos.byteLength }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [2, 2, 0] }],
      },
      Buffer.from(unassignedPos.buffer),
    );

  const anonUnassigned = makeUnassignedGlb(null);
  assert.deepEqual(inspectGlbBuffer(anonUnassigned, 'anon.glb').materials.map((m) => m.name), ['@mesh:0:prim:0']);
  assert.deepEqual(await parseWithThree(anonUnassigned), ['@mesh:0:prim:0']);

  const dottedUnassigned = makeUnassignedGlb('House Node.001');
  assert.deepEqual(inspectGlbBuffer(dottedUnassigned, 'dotted.glb').materials.map((m) => m.name), ['@mesh:0:prim:0']);
  assert.deepEqual(await parseWithThree(dottedUnassigned), ['@mesh:0:prim:0']);

  // 5) Draco-compressed GLB rejected explicitly
  const dracoBuf = packGlb({
    asset: { version: '2.0' },
    extensionsRequired: ['KHR_draco_mesh_compression'],
  });
  assert.throws(() => inspectGlbBuffer(dracoBuf, 'draco.glb'), /KHR_draco_mesh_compression/i);
  assert.throws(() => inspectGlbBuffer(Buffer.from('not-a-glb')), /valid binary GLB|too small/i);

  // 6) Real sample GLBs shipped inside the repo (always run on a fresh clone!)
  const nobita = await inspectGlbFile(NOBITA_GLB);
  assert.ok(nobita.totalTriangles > 5000);
  assert.ok(nobita.materials.length >= 20);
  assert.equal(nobita.hasAnyUV, false);

  const stage = await inspectGlbFile(STAGE_GLB);
  assert.ok(stage.totalTriangles > 10000);
  const stageMatNames = new Set(stage.materials.map((m) => m.name));
  assert.ok(stageMatNames.has('truss'));
  assert.ok(stageMatNames.has('brass'));
  assert.ok(stageMatNames.has('ceramic'));
});

test('matchMaterialPreset resolves compound & conflicting material names accurately across backends', () => {
  const cases = [
    ['frosted_glass', 'frosted_glass'],
    ['window_frame', 'metal'],
    ['windowFrame', 'metal'],
    ['wood_frame', 'wood'],
    ['wooden_window_frame', 'wood'],
    ['wooden_ceiling', 'wood'],
    ['concrete_floor', 'concrete'],
    ['stone_floor', 'stone'],
    ['tile_floor', 'tile'],
    ['metal_floor', 'metal'],
    ['brick_wall', 'stone'],
    ['lamp_post', 'metal'],
    ['roof_tile', 'roof'],
    ['porch_lamp', 'emissive'],
    ['win_glass', 'glass'],
    ['window', 'glass'],
    ['truss', 'metal'],
    ['ceramic', 'ceramic_clay'],
    ['vase', 'ceramic_clay'],
    ['ceramic_vase', 'ceramic_clay'],
    ['cloth', 'cloth'],
    ['hair', null],
  ];

  for (const source of ['procedural', 'polyhaven']) {
    for (const [name, expected] of cases) {
      const hit = matchMaterialPreset({ name, baseColor: [0.6, 0.6, 0.6], alpha: 1, metallic: 0.1, roughness: 0.6 }, source);
      assert.equal(hit?.presetId ?? null, expected, `source=${source}, material="${name}"`);
    }
  }
});

test('generateRecipeFromGlb and validateRecipe catch schema errors, non-finite vectors, and invalid lights', async () => {
  const stage = await inspectGlbFile(STAGE_GLB);
  const { recipe, matched, unmatched } = generateRecipeFromGlb(stage, {
    modelUrl: '/dist/stage.glb',
    source: 'procedural',
  });
  assert.equal(recipe.uvMode, 'auto');
  assert.ok(matched.some((m) => m.name === 'truss' && m.preset === 'metal'));
  assert.ok(unmatched.some((u) => u.name === 'hair'));

  const okRes = validateRecipe(recipe, { workspaceRoot: PKG_ROOT, glbInspection: stage });
  assert.equal(okRes.valid, true);
  assert.ok(okRes.unmatchedInModel.some((u) => u.name === 'hair'));

  const badRecipe = {
    model: '/dist/nobita.glb',
    uvMode: 'invalid_mode',
    defaultEnvironment: 'missing_env',
    defaultCamera: 'hero',
    render: { oidnWeights: 'unknown_weights.tza' },
    environments: { afternoon: {} },
    cameras: {
      hero: { position: [1, Number.NaN, 3], target: ['0', 0, 0], fov: 200 },
    },
    lights: [
      { type: 'area', position: [1, 2], intensity: -5, decay: 'oops', distance: -1, enabled: 'yes' },
      { type: 'spot', angleDeg: -50, penumbra: 1.5, radius: -2, visibleToCameraRays: 1 },
      { type: 'rect', position: [0, 3, 0], width: 0, height: -2 },
    ],
    materials: { typo_wall_name: { tint: [1, 1, 1] } },
  };
  const badRes = validateRecipe(badRecipe, { workspaceRoot: PKG_ROOT, glbInspection: stage });
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some((e) => e.includes('uvMode')));
  assert.ok(badRes.errors.some((e) => e.includes('oidnWeights')));
  assert.ok(badRes.errors.some((e) => e.includes('defaultEnvironment')));
  assert.ok(badRes.errors.some((e) => e.includes('position') && e.includes('3 finite numbers')));
  assert.ok(badRes.errors.some((e) => e.includes('target') && e.includes('3 finite numbers')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[0]') && e.includes('invalid type')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[0]') && e.includes('intensity')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[0]') && e.includes('decay')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[0]') && e.includes('distance')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[0]') && e.includes('enabled')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[1]') && e.includes('angleDeg')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[1]') && e.includes('penumbra')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[1]') && e.includes('radius')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[1]') && e.includes('visibleToCameraRays')));
  assert.ok(badRes.errors.some((e) => e.includes('lights[2]') && e.includes('width')));
  assert.ok(badRes.unusedInRecipe.includes('typo_wall_name'));
});

test('applyMetricBoxUVs honors auto, keep, and box modes with true metric scaling', () => {
  const geom1 = new THREE.BoxGeometry(2, 4, 2);
  geom1.deleteAttribute('uv');
  const mesh1 = new THREE.Mesh(geom1, new THREE.MeshStandardMaterial());
  const r1 = applyMetricBoxUVs(THREE, mesh1, 2.0, 0, 'auto');
  assert.equal(r1.modeApplied, 'box');
  const uv1 = mesh1.geometry.attributes.uv;
  let maxV = -Infinity, minV = Infinity;
  for (let i = 0; i < uv1.count; i++) {
    maxV = Math.max(maxV, uv1.getY(i));
    minV = Math.min(minV, uv1.getY(i));
  }
  assert.ok(Math.abs((maxV - minV) - 2.0) < 1e-4);

  const geom2 = new THREE.BoxGeometry(2, 2, 2);
  const origU0 = geom2.attributes.uv.getX(0);
  const mesh2 = new THREE.Mesh(geom2, new THREE.MeshStandardMaterial());
  assert.equal(applyMetricBoxUVs(THREE, mesh2, 2.0, 0, 'auto').modeApplied, 'kept');
  assert.equal(mesh2.geometry.attributes.uv.getX(0), origU0);
  assert.equal(applyMetricBoxUVs(THREE, mesh2, 1.0, 0, 'box').modeApplied, 'box');
});

test('verifyMagicBytes and Poly Haven cache enforce strict offline SHA-256 and backfill legacy manifests', async () => {
  const jpgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11)]);
  const hdrBuf = Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n' + 'A'.repeat(32));
  assert.equal(verifyMagicBytes(jpgBuf, '.jpg'), true);
  assert.equal(verifyMagicBytes(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]), '.png'), true);
  assert.equal(verifyMagicBytes(hdrBuf, '.hdr'), true);
  assert.equal(verifyMagicBytes(Buffer.from('<html>404 Not Found</html>'), '.jpg'), false);
  assert.equal(verifyMagicBytes(Buffer.from('version https://git-lfs.github.com/spec/v1'), '.hdr'), false);

  const tmpCache = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-ph-test-'));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Unexpected network call in cache test');
  };

  try {
    // Stage legacy texture & HDRI manifests WITHOUT sha256
    const texDir = path.join(tmpCache, 'textures', 'demo_wall');
    const hdrDir = path.join(tmpCache, 'hdris', 'demo_sky');
    await fsp.mkdir(texDir, { recursive: true });
    await fsp.mkdir(hdrDir, { recursive: true });
    await fsp.writeFile(path.join(texDir, 'diffuse.jpg'), jpgBuf);
    await fsp.writeFile(path.join(texDir, 'manifest.json'), JSON.stringify({ id: 'demo_wall', resolution: '1k', files: { diffuse: 'diffuse.jpg' } }));
    await fsp.writeFile(path.join(hdrDir, 'demo_sky_1k.hdr'), hdrBuf);
    await fsp.writeFile(path.join(hdrDir, 'manifest.json'), JSON.stringify({ id: 'demo_sky', resolution: '1k', file: 'demo_sky_1k.hdr' }));

    // Strict offline rejects legacy unhashed manifests without network calls
    await assert.rejects(() => fetchTextureAsset('demo_wall', tmpCache, '1k', { offline: true }), /missing sha256/i);
    await assert.rejects(() => fetchHdriAsset('demo_sky', tmpCache, '1k', { offline: true }), /missing sha256/i);
    assert.equal(fetchCalls, 0);

    // Online verification backfills sha256 locally without downloading
    const texMeta = await fetchTextureAsset('demo_wall', tmpCache, '1k', { offline: false });
    const hdrMeta = await fetchHdriAsset('demo_sky', tmpCache, '1k', { offline: false });
    assert.equal(texMeta.sha256.diffuse, sha256Hex(jpgBuf));
    assert.equal(hdrMeta.sha256, sha256Hex(hdrBuf));
    assert.equal(fetchCalls, 0);

    // Now strict offline passes
    const texOff = await fetchTextureAsset('demo_wall', tmpCache, '1k', { offline: true });
    const hdrOff = await fetchHdriAsset('demo_sky', tmpCache, '1k', { offline: true });
    assert.equal(texOff.id, 'demo_wall');
    assert.equal(hdrOff.id, 'demo_sky');

    // Tampering cached bytes fails offline SHA-256 verification
    const tampered = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x99)]);
    await fsp.writeFile(path.join(texDir, 'diffuse.jpg'), tampered);
    await assert.rejects(() => fetchTextureAsset('demo_wall', tmpCache, '1k', { offline: true }), /SHA-256 mismatch/i);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    await fsp.rm(tmpCache, { recursive: true, force: true });
  }
});

test('fetchOidnWeights never calls network offline on missing, 50 KB truncated, or tampered caches', async () => {
  assert.match(WEIGHT_SOURCES.balanced.sha256, /^[a-f0-9]{64}$/);
  assert.match(WEIGHT_SOURCES.small.sha256, /^[a-f0-9]{64}$/);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-oidn-test-'));
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Network must not be called in offline mode');
  };

  try {
    // 1) Missing file offline -> rejects, 0 network calls
    await assert.rejects(() => fetchOidnWeights(tmpDir, 'balanced', { offline: true }), /Offline mode/i);
    assert.equal(fetchCalls, 0);

    // 2) Truncated 50 KB file offline -> rejects, 0 network calls (regression test for <=100KB bypass)
    const fakeDir = path.join(tmpDir, 'oidn');
    await fsp.mkdir(fakeDir, { recursive: true });
    await fsp.writeFile(path.join(fakeDir, WEIGHT_SOURCES.balanced.file), Buffer.alloc(50_000, 0x42));
    await assert.rejects(() => fetchOidnWeights(tmpDir, 'balanced', { offline: true }), /truncated/i);
    assert.equal(fetchCalls, 0);

    // 3) Full-size 150 KB wrong-hash file offline -> rejects SHA-256 mismatch, 0 network calls
    await fsp.writeFile(path.join(fakeDir, WEIGHT_SOURCES.balanced.file), Buffer.alloc(150_000, 0x42));
    await assert.rejects(() => fetchOidnWeights(tmpDir, 'balanced', { offline: true }), /SHA-256 mismatch/i);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('workspace URL path resolution rejects out-of-root and cross-drive Windows paths', () => {
  const root = path.resolve(PKG_ROOT);
  assert.equal(toWorkspaceUrlPath(root, path.join(root, 'dist', 'nobita.glb')), '/dist/nobita.glb');
  assert.equal(isInsideDir(root, path.join(root, 'dist', 'nobita.glb')), true);
  assert.equal(isInsideDir(root, path.resolve(root, '..', 'outside.glb')), false);
  assert.throws(() => toWorkspaceUrlPath(root, path.resolve(root, '..', 'outside.glb')), /outside workspace root/i);

  if (process.platform === 'win32') {
    const otherDrive = root[0].toUpperCase() === 'C' ? 'Z:\\other\\model.glb' : 'C:\\other\\model.glb';
    assert.equal(isInsideDir(root, otherDrive), false);
    assert.throws(() => toWorkspaceUrlPath(root, otherDrive), /outside workspace root|different drive/i);
  }

  assert.equal(getAssetCacheDir(root, undefined), path.join(root, 'cache'));
  assert.equal(getAssetCacheDir(root, '2k'), path.join(root, 'cache'));
  assert.equal(getAssetCacheDir(root, '1k'), path.join(root, 'cache-1k'));
  assert.equal(DEFAULT_BUILD_RESOLUTION, '1k');
  assert.equal(getEffectiveResolution({ defaultTextureResolution: '1k' }, undefined), '1k');
  assert.equal(getEffectiveResolution({ defaultTextureResolution: '1k' }, '2k'), '2k');
  assert.equal(getAssetCacheUrl('1k'), '/sculta-lookdev/cache-1k');
  assert.equal(getOidnBaseUrl(), '/sculta-lookdev/cache');
  assert.deepEqual(resolveOidnWeightSpec('small'), { profile: 'small', file: WEIGHT_SOURCES.small.file, isKnown: true });
  assert.deepEqual(resolveOidnWeightSpec(WEIGHT_SOURCES.small.file), { profile: 'small', file: WEIGHT_SOURCES.small.file, isKnown: true });
  assert.equal(getOidnProfileForRecipe({ render: { oidnWeights: 'small' } }), 'small');
  assert.equal(getOidnProfileForRecipe({ render: { oidnWeights: WEIGHT_SOURCES.small.file } }), 'small');
  assert.equal(getOidnProfileForRecipe({ render: { oidnWeights: WEIGHT_SOURCES.balanced.file } }), 'balanced');
  assert.throws(() => getOidnProfileForRecipe({ render: { oidnWeights: 'bogus.tza' } }), /Unsupported render\.oidnWeights/);
});

test('serve --res 1k separates texture cacheBase from oidnBase so OIDN weights never 404', async () => {
  const { server, studioUrl, resolution } = await runServe({
    recipePath: path.join(PKG_ROOT, 'recipes', 'nobita.lookdev.json'),
    port: 0,
    resolution: '1k',
  });
  try {
    assert.equal(resolution, '1k');
    const parsed = new URL(studioUrl, 'http://127.0.0.1');
    assert.equal(parsed.searchParams.get('cacheBase'), '/sculta-lookdev/cache-1k');
    assert.equal(parsed.searchParams.get('oidnBase'), '/sculta-lookdev/cache');

    const { port } = server.address();
    const studioRes = await fetch(`http://127.0.0.1:${port}/sculta-lookdev/studio/index.html`);
    assert.equal(studioRes.status, 200);
    const oidnPath = path.join(PKG_ROOT, 'cache', 'oidn', WEIGHT_SOURCES.balanced.file);
    if (fs.existsSync(oidnPath)) {
      const r = await fetch(`http://127.0.0.1:${port}${parsed.searchParams.get('oidnBase')}/oidn/${WEIGHT_SOURCES.balanced.file}`);
      assert.equal(r.status, 200);
    }
  } finally {
    server.close();
  }
});

test('offline Poly Haven 1K cache resolution and buildStaticBundle work end-to-end', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-build-test-'));
  try {
    // Stage a self-contained Poly Haven 1K recipe + verified cache-1k
    const distDir = path.join(tmpRoot, 'dist');
    const cache1k = path.join(tmpRoot, 'cache-1k');
    const texDir = path.join(cache1k, 'textures', 'demo_wall');
    const hdrDir = path.join(cache1k, 'hdris', 'demo_sky');
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(texDir, { recursive: true });
    await fsp.mkdir(hdrDir, { recursive: true });

    const jpgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x22)]);
    const hdrBuf = Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n' + 'B'.repeat(32));
    await fsp.writeFile(path.join(texDir, 'diffuse.jpg'), jpgBuf);
    await fsp.writeFile(
      path.join(texDir, 'manifest.json'),
      JSON.stringify({ id: 'demo_wall', resolution: '1k', files: { diffuse: 'diffuse.jpg' }, sha256: { diffuse: sha256Hex(jpgBuf) } }),
    );
    await fsp.writeFile(path.join(hdrDir, 'demo_sky_1k.hdr'), hdrBuf);
    await fsp.writeFile(
      path.join(hdrDir, 'manifest.json'),
      JSON.stringify({ id: 'demo_sky', resolution: '1k', file: 'demo_sky_1k.hdr', sha256: sha256Hex(hdrBuf) }),
    );

    const glbPath = path.join(distDir, 'fixture.glb');
    await fsp.writeFile(glbPath, buildFixtureGlb({ materials: ['wall_stucco'] }));
    const phRecipe = {
      name: 'PolyHaven Offline Fixture',
      model: '/dist/fixture.glb',
      defaultTextureResolution: '1k',
      defaultHdriResolution: '1k',
      defaultEnvironment: 'afternoon',
      defaultCamera: 'hero',
      environments: { afternoon: { label: 'Day', polyhaven: 'demo_sky', resolution: '1k' } },
      cameras: { hero: { position: [5, 3, 5], target: [0, 1, 0] } },
      materials: { wall_stucco: { polyhaven: 'demo_wall', resolution: '1k' } },
    };

    // 1) Offline resolve against cache-1k succeeds
    const resolved = await resolveRecipeAssets(phRecipe, cache1k, () => {}, { offline: true });
    assert.equal(resolved.textures.demo_wall.resolution, '1k');
    assert.equal(resolved.hdris.demo_sky.resolution, '1k');

    // 2) Full offline buildStaticBundle: ALWAYS executes even on a clean fresh clone (no cache skip!)
    // First verify real fetchOidnWeights fails offline when OIDN is missing
    const recipePath = path.join(tmpRoot, 'ph.json');
    const phRecipeWithSmallAlias = { ...phRecipe, render: { oidnWeights: 'small' } };
    await fsp.writeFile(recipePath, JSON.stringify(phRecipeWithSmallAlias, null, 2));
    await assert.rejects(
      () =>
        buildStaticBundle({
          pkgRoot: tmpRoot,
          workspaceRoot: tmpRoot,
          recipePath,
          outDir: path.join(tmpRoot, 'out-fail'),
          resolution: '1k',
          offline: true,
        }),
      /Offline mode.*OIDN/i,
    );

    // Then run the FULL Poly Haven 1K offline bundle build unconditionally (staging real OIDN if cached, else deterministic stub)
    await fsp.mkdir(path.join(tmpRoot, 'cache', 'oidn'), { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fsp.symlink(path.join(PKG_ROOT, 'lib'), path.join(tmpRoot, 'lib'), linkType);
    await fsp.symlink(path.join(PKG_ROOT, 'node_modules'), path.join(tmpRoot, 'node_modules'), linkType);

    const localSmallOidn = path.join(PKG_ROOT, 'cache', 'oidn', WEIGHT_SOURCES.small.file);
    const targetSmallOidn = path.join(tmpRoot, 'cache', 'oidn', WEIGHT_SOURCES.small.file);
    let oidnFetcher = fetchOidnWeights;
    if (fs.existsSync(localSmallOidn)) {
      await fsp.copyFile(localSmallOidn, targetSmallOidn);
    } else {
      await fsp.writeFile(targetSmallOidn, Buffer.alloc(1024, 0x55));
      oidnFetcher = async (_dir, profile) => ({
        profile,
        file: WEIGHT_SOURCES[profile].file,
        path: targetSmallOidn,
        bytes: 1024,
        sha256: WEIGHT_SOURCES[profile].sha256,
        cached: true,
        verified: true,
      });
    }

    const phOut = path.join(tmpRoot, 'deploy-ph-1k');
    const phStats = await buildStaticBundle({
      pkgRoot: tmpRoot,
      workspaceRoot: tmpRoot,
      recipePath,
      outDir: phOut,
      resolution: '1k',
      offline: true,
      oidnFetcher,
    });
    assert.equal(phStats.textureCount, 1);
    assert.equal(phStats.hdriCount, 1);
    assert.ok(fs.existsSync(path.join(phOut, 'assets', 'textures', 'demo_wall', 'diffuse.jpg')));
    assert.ok(fs.existsSync(path.join(phOut, 'assets', 'hdris', 'demo_sky', 'demo_sky_1k.hdr')));
    assert.ok(fs.existsSync(path.join(phOut, 'assets', 'oidn', WEIGHT_SOURCES.small.file)));
    assert.ok(fs.existsSync(path.join(phOut, 'lib', 'constants.mjs')));
    assert.ok(fs.existsSync(path.join(phOut, 'lib', 'progress-ui.mjs')));
    const portableIndex = JSON.parse(await fsp.readFile(path.join(phOut, 'assets', 'resolved-assets.json'), 'utf8'));
    assert.deepEqual(Object.keys(portableIndex).sort(), ['hdris', 'textures']);
    // Alias "small" MUST be normalized to the real .tza filename inside built recipe.json
    const builtPhRecipe = JSON.parse(await fsp.readFile(path.join(phOut, 'recipe.json'), 'utf8'));
    assert.equal(builtPhRecipe.render.oidnWeights, WEIGHT_SOURCES.small.file);

    // 2b) Pure procedural offline buildStaticBundle (always executes)
    const procOut = path.join(tmpRoot, 'deploy-proc');
    const procRecipePath = path.join(tmpRoot, 'proc.json');
    const inspected = await inspectGlbFile(glbPath);
    const { recipe: procRecipe } = generateRecipeFromGlb(inspected, { modelUrl: '/dist/fixture.glb', source: 'procedural' });
    procRecipe.render.oidnWeights = 'small';
    await fsp.writeFile(procRecipePath, JSON.stringify(procRecipe, null, 2));

    const stats = await buildStaticBundle({
      pkgRoot: tmpRoot,
      workspaceRoot: tmpRoot,
      recipePath: procRecipePath,
      outDir: procOut,
      resolution: '1k',
      offline: true,
      oidnFetcher,
    });
    assert.ok(stats.fileCount > 100);
    assert.equal(stats.textureCount, 0);
    assert.ok(fs.existsSync(path.join(procOut, 'lib', 'constants.mjs')));
    assert.ok(fs.existsSync(path.join(procOut, 'lib', 'progress-ui.mjs')));
    assert.ok(fs.existsSync(path.join(procOut, 'assets', 'oidn', WEIGHT_SOURCES.small.file)));
  } finally {
    await fsp.unlink(path.join(tmpRoot, 'lib')).catch(() => {});
    await fsp.unlink(path.join(tmpRoot, 'node_modules')).catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('MCP stdio server handles version negotiation, null/malformed/batch/notifications, and all tool paths', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lookdev-mcp-test-'));
  const child = spawn(process.execPath, [path.join(PKG_ROOT, 'bin', 'mcp.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let exitedEarly = false;
  child.on('exit', () => { exitedEarly = true; });

  try {
    const distDir = path.join(tmpRoot, 'dist');
    await fsp.mkdir(distDir, { recursive: true });
    const glbPath = path.join(distDir, 'mcp-fixture.glb');
    const recipeOut = path.join(tmpRoot, 'mcp-fixture.procedural.json');
    const uncachedRecipe = path.join(tmpRoot, 'uncached.json');
    await fsp.writeFile(glbPath, buildFixtureGlb({ materials: ['wall_stucco', 'roof_tile', 'hair'] }));
    await fsp.writeFile(
      uncachedRecipe,
      JSON.stringify({
        model: '/dist/mcp-fixture.glb',
        environments: { afternoon: { polyhaven: 'nonexistent_sky_xyz', resolution: '1k' } },
        cameras: { hero: { position: [5, 3, 5], target: [0, 1, 0] } },
        materials: { wall_stucco: { polyhaven: 'nonexistent_tex_xyz', resolution: '1k' } },
      }),
    );

    const messages = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) messages.push(JSON.parse(line));
      }
    });

    const waitCount = (n) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`MCP test timed out waiting for ${n} messages (got ${messages.length})`)), 8000);
        const check = setInterval(() => {
          if (messages.length >= n) {
            clearInterval(check);
            clearTimeout(t);
            resolve();
          }
        }, 25);
      });

    const sendRaw = (str) => child.stdin.write(str + '\n');
    const sendJson = (obj) => sendRaw(JSON.stringify(obj));

    // 1) Protocol version negotiation (2025-06-18 and 2024-11-05)
    sendJson({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    sendJson({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    // 2) Malformed / null / missing jsonrpc / empty batch must NOT crash the server
    sendRaw('null');
    sendRaw('{broken');
    sendRaw('[]');
    sendJson({ id: 3, method: 'ping' }); // missing jsonrpc: "2.0" -> -32600
    // 3) Notification without id MUST produce zero responses, followed by a batch request
    sendJson({ jsonrpc: '2.0', method: 'tools/list' });
    sendJson([
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', method: 'tools/list' },
      { jsonrpc: '2.0', id: 11, method: 'tools/list' },
    ]);
    await waitCount(7);
    assert.equal(exitedEarly, false);

    assert.equal(messages[0].result.protocolVersion, '2025-06-18');
    assert.equal(messages[1].result.protocolVersion, '2024-11-05');
    assert.equal(messages[2].error.code, -32600); // null -> Invalid Request
    assert.equal(messages[3].error.code, -32700); // parse error
    assert.equal(messages[4].error.code, -32600); // empty batch -> Invalid Request
    assert.equal(messages[5].error.code, -32600); // missing jsonrpc -> Invalid Request
    assert.ok(Array.isArray(messages[6]));
    assert.equal(messages[6].length, 2); // notification suppressed inside batch
    assert.equal(messages[6][0].id, 10);
    assert.equal(messages[6][1].id, 11);

    // 4) Exercise tool calls: success, execution errors (isError: true), and protocol errors (-32602)
    sendJson({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'lookdev_init', arguments: { modelPath: glbPath, outPath: recipeOut, root: tmpRoot, source: 'procedural' } },
    });
    await waitCount(8);
    const initData = JSON.parse(messages[7].result.content[0].text);
    assert.equal(messages[7].result.isError, false);
    assert.equal(initData.ok, true);
    assert.ok(initData.unmatched.some((u) => u.name === 'hair'));

    sendJson({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'lookdev_validate', arguments: { recipePath: recipeOut, root: tmpRoot, offline: false } },
    });
    sendJson({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'lookdev_fetch', arguments: { recipePath: uncachedRecipe, resolution: '1k', offline: true } },
    });
    sendJson({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'lookdev_build', arguments: { recipePath: uncachedRecipe, outDir: path.join(tmpRoot, 'out'), root: tmpRoot, resolution: '1k', offline: true } },
    });
    sendJson({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'lookdev_render', arguments: { recipePath: recipeOut } }, // missing required outPath -> -32602
    });
    sendJson({
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} }, // unknown tool -> -32602
    });
    sendJson({
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: { name: 'lookdev_render', arguments: { recipePath: recipeOut, outPath: path.join(tmpRoot, 'a.png'), samples: 'bad' } }, // wrong type -> -32602
    });
    sendJson({
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: { name: 'lookdev_validate', arguments: { recipePath: '   ' } }, // whitespace-only string -> -32602
    });
    await waitCount(15);

    assert.equal(messages[8].result.isError, false); // validate success
    assert.equal(messages[9].result.isError, true); // execution error: offline fetch missing asset
    assert.equal(messages[10].result.isError, true); // execution error: offline build missing asset
    assert.equal(messages[11].error.code, -32602); // protocol error: missing outPath
    assert.equal(messages[12].error.code, -32602); // protocol error: unknown tool
    assert.equal(messages[13].error.code, -32602); // protocol error: samples wrong type
    assert.equal(messages[14].error.code, -32602); // protocol error: whitespace-only recipePath
  } finally {
    child.kill();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
