import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import { ERROR_CODES, WARNING_CODES, LookdevError } from '../lib/core/errors.mjs';
import { PKG_VERSION, USER_AGENT } from '../lib/core/version.mjs';
import { sha256Hex } from '../lib/core/hash.mjs';
import {
  DEFAULT_RESOLUTION,
  OIDN_WEIGHT_FILE,
  getCacheRoot,
  getEffectiveResolution,
  getOidnWeightPath,
  getOidnWeightUrl,
  getPolyhavenAssetDir,
  getPolyhavenAssetUrl,
} from '../lib/core/cache.mjs';
import { ensureOidnWeights } from '../lib/core/oidn.mjs';
import { verifyMagicBytes, buildResolutionOrder, resolveRecipeAssets } from '../lib/core/polyhaven.mjs';
import { inspectScultaGlbBuffer, inspectScultaGlbFile } from '../lib/core/sculta-glb.mjs';
import {
  MATERIAL_PRESETS,
  ENVIRONMENT_PRESETS,
  QUALITY_PRESETS,
  normalizeMaterialSource,
  resolveMaterialPreset,
  resolveEnvironmentPreset,
} from '../lib/core/presets.mjs';
import {
  VALID_UV_MODES,
  VALID_BACKDROP_STYLES,
  VALID_MATERIAL_FIELDS,
  parseInlineMaterials,
  buildStarterRecipe,
  buildSessionRecipe,
  validateRecipe,
} from '../lib/core/recipe.mjs';
import { applyMetricBoxUVs } from '../lib/engine/box-uv.mjs';
import { listProceduralMaterials, generateProceduralPbrSet } from '../lib/engine/procedural-materials.mjs';
import {
  buildStandardViewCamera,
  buildTurntableCameras,
  resolveBatchRenderPlan,
  resolveBatchOutputPaths,
} from '../lib/core/views.mjs';
import { PKG_ROOT, isInsideDir, toWorkspaceUrlPath } from '../lib/runtime/workspace-paths.mjs';
import { createStudioServer } from '../lib/runtime/server.mjs';
import { prepareSession } from '../lib/runtime/workflows.mjs';
import { createLookdevMcpServer } from '../lib/runtime/mcp-server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'cli.mjs');
const MCP_PATH = path.join(PKG_ROOT, 'bin', 'mcp.mjs');

/** Packs a glTF 2.0 JSON object + binary buffer into a valid binary `.glb` Buffer. */
function packGlb(gltfObj, binBuf = Buffer.alloc(0)) {
  const jsonRaw = Buffer.from(JSON.stringify(gltfObj), 'utf8');
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (binBuf.length % 4)) % 4;
  const binChunk = Buffer.concat([binBuf, Buffer.alloc(binPad, 0x00)]);

  const totalLength = 12 + 8 + jsonChunk.length + (binChunk.length > 0 ? 8 + binChunk.length : 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);

  if (binChunk.length === 0) return Buffer.concat([header, jsonHdr, jsonChunk]);

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
}

/** Builds a rich Sculta 0.5.0-compliant GLB carrying named materials, UV, vcolor, embedded texture, camera, lights, unassigned part, and GPU instancing. */
function buildSculta050FixtureGlb() {
  const pos = new Float32Array([
    0, 0, 0, 2, 0, 0, 0, 2, 0,
  ]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const col = new Float32Array([1, 0.2, 0.2, 1, 0.2, 1, 0.2, 1, 0.2, 0.2, 1, 1]);
  const idx = new Uint16Array([0, 1, 2]);
  const instTrans = new Float32Array([
    0, 0, 0,
    3, 0, 0,
    6, 0, 0,
  ]);

  const parts = [
    Buffer.from(pos.buffer),
    Buffer.from(uv.buffer),
    Buffer.from(col.buffer),
    Buffer.from(idx.buffer),
    Buffer.alloc(2), // 4-byte align
    Buffer.from(instTrans.buffer),
  ];
  const bin = Buffer.concat(parts);

  const offPos = 0;
  const offUv = pos.byteLength;
  const offCol = offUv + uv.byteLength;
  const offIdx = offCol + col.byteLength;
  const offInst = offIdx + idx.byteLength + 2;

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'sculta-core 0.5',
      extras: { sculta_yup: true },
    },
    extensionsUsed: [
      'KHR_lights_punctual',
      'KHR_materials_transmission',
      'KHR_materials_ior',
      'KHR_materials_emissive_strength',
      'EXT_mesh_gpu_instancing',
    ],
    extensions: {
      KHR_lights_punctual: {
        lights: [
          { name: 'sun_main', type: 'directional', color: [1, 0.95, 0.85], intensity: 3.0 },
          { name: 'lamp_key', type: 'point', color: [1, 0.8, 0.5], intensity: 12.0, range: 8.0 },
          {
            name: 'spot_fill',
            type: 'spot',
            color: [0.8, 0.9, 1],
            intensity: 20.0,
            spot: { innerConeAngle: 0.2, outerConeAngle: 0.5 },
          },
        ],
      },
    },
    scene: 0,
    scenes: [{ nodes: [0, 1, 2, 3, 4, 5, 6] }],
    cameras: [
      {
        name: 'hero_cam',
        type: 'perspective',
        perspective: { yfov: (40 * Math.PI) / 180, znear: 0.1, zfar: 200 },
      },
    ],
    images: [{ uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }],
    textures: [{ source: 0 }],
    materials: [
      {
        name: 'painted_wall',
        pbrMetallicRoughness: {
          baseColorFactor: [0.8, 0.7, 0.6, 1],
          metallicFactor: 0.0,
          roughnessFactor: 0.85,
          baseColorTexture: { index: 0 },
        },
      },
      {
        name: 'tinted_glass',
        alphaMode: 'BLEND',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [0.5, 0.7, 0.9, 0.8],
          metallicFactor: 0.0,
          roughnessFactor: 0.05,
        },
        emissiveFactor: [0.2, 0.3, 0.4],
        extensions: {
          KHR_materials_transmission: { transmissionFactor: 0.85 },
          KHR_materials_ior: { ior: 1.52 },
          KHR_materials_emissive_strength: { emissiveStrength: 2.5 },
        },
      },
    ],
    nodes: [
      { name: 'WallPart', mesh: 0 },
      { name: 'GlassPart', mesh: 1 },
      { name: 'BareBracket', mesh: 2 },
      {
        name: 'InstancedPillar',
        mesh: 0,
        extensions: {
          EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 4 } },
        },
      },
      { name: 'hero_cam', camera: 0, translation: [4, 2, 8], rotation: [0, 0, 0, 1] },
      { name: 'sun_main', translation: [5, 10, 5], rotation: [-0.3826834, 0, 0, 0.9238795], extensions: { KHR_lights_punctual: { light: 0 } } },
      { name: 'spot_fill', translation: [2, 3, 2], rotation: [0, 0, 0, 1], extensions: { KHR_lights_punctual: { light: 2 } } },
    ],
    meshes: [
      {
        name: 'WallMesh',
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 3, material: 0, mode: 4 }],
      },
      {
        name: 'GlassMesh',
        primitives: [{ attributes: { POSITION: 0, COLOR_0: 2 }, indices: 3, material: 1, mode: 4 }],
      },
      {
        name: 'BareMesh',
        primitives: [{ attributes: { POSITION: 0 }, indices: 3, mode: 4 }],
      },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: offPos, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: offUv, byteLength: uv.byteLength },
      { buffer: 0, byteOffset: offCol, byteLength: col.byteLength },
      { buffer: 0, byteOffset: offIdx, byteLength: idx.byteLength },
      { buffer: 0, byteOffset: offInst, byteLength: instTrans.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [2, 2, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
      { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 4, componentType: 5126, count: 3, type: 'VEC3' },
    ],
  };

  return packGlb(gltf, bin);
}

test('1. Architecture layering discipline: core has zero runtime/engine deps and engine has zero node:* deps', async () => {
  const coreFiles = (await fsp.readdir(path.join(PKG_ROOT, 'lib', 'core'))).filter((f) => f.endsWith('.mjs'));
  for (const f of coreFiles) {
    const src = await fsp.readFile(path.join(PKG_ROOT, 'lib', 'core', f), 'utf8');
    assert.ok(!src.includes('node:http'), `lib/core/${f} must not import node:http`);
    assert.ok(!src.includes('node:child_process'), `lib/core/${f} must not import node:child_process`);
    assert.ok(!src.includes('../runtime/'), `lib/core/${f} must not depend on lib/runtime`);
    assert.ok(!src.includes('../engine/'), `lib/core/${f} must not depend on lib/engine`);
  }

  const engineFiles = (await fsp.readdir(path.join(PKG_ROOT, 'lib', 'engine'))).filter((f) => f.endsWith('.mjs'));
  for (const f of engineFiles) {
    const src = await fsp.readFile(path.join(PKG_ROOT, 'lib', 'engine', f), 'utf8');
    assert.ok(!src.includes('from \'node:'), `lib/engine/${f} must remain browser-safe (no node:* imports)`);
    assert.ok(!src.includes('../runtime/'), `lib/engine/${f} must not depend on lib/runtime`);
  }
});

test('2. Sculta 0.5.0 GLB contract: materials, embedded textures, vcolor, unassigned parts, cameras, lights, instancing', () => {
  const buf = buildSculta050FixtureGlb();
  const info = inspectScultaGlbBuffer(buf, 'sculta050.glb');

  assert.equal(info.sculta.isSculta, true);
  assert.equal(info.sculta.yUp, true);
  assert.equal(info.hasAnyUV, true);
  assert.equal(info.allHaveUV, false);
  assert.equal(info.hasAnyVertexColors, true);
  assert.equal(info.hasAnyEmbeddedTexture, true);
  assert.equal(info.instanceCount, 6); // 1 wall + 1 glass + 1 bare + 3 instanced pillars
  assert.equal(info.totalTriangles, 6);
  // Instanced pillar extends X up to 6 + 2 = 8
  assert.equal(info.bbox.max[0], 8);

  const wall = info.materials.find((m) => m.name === 'painted_wall');
  const glass = info.materials.find((m) => m.name === 'tinted_glass');
  assert.ok(wall && wall.hasBaseColorTexture && wall.hasUV);
  assert.ok(glass && glass.hasVertexColors && glass.transmission === 0.85 && glass.ior === 1.52 && glass.emissiveStrength === 2.5);
  assert.equal(glass.alphaMode, 'BLEND');
  assert.equal(glass.doubleSided, true);

  // Unassigned bare part reported separately, NOT polluted into materials
  assert.equal(info.unassignedParts.length, 1);
  assert.equal(info.unassignedParts[0].partName, 'BareBracket');

  // Sculta 0.5.0 camera & KHR_lights_punctual extracted cleanly
  assert.equal(info.cameras.length, 1);
  assert.equal(info.cameras[0].name, 'hero_cam');
  assert.equal(info.cameras[0].fov, 40);
  assert.deepEqual(info.cameras[0].position, [4, 2, 8]);

  assert.equal(info.lights.length, 2);
  assert.equal(info.lights[0].type, 'directional');
  assert.equal(info.lights[0].name, 'sun_main');
  assert.equal(info.lights[1].type, 'spot');
  assert.ok(info.lights[1].outerConeDeg > info.lights[1].innerConeDeg);
});

test('3. Sculta GLB fail-fast contract rejects unnamed materials, compressed GLB, sparse accessors, and non-TRIANGLES', () => {
  const pos = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const makeSimpleGlb = (mutate) => {
    const gltf = {
      asset: { version: '2.0', generator: 'test' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'N', mesh: 0 }],
      meshes: [{ name: 'M', primitives: [{ attributes: { POSITION: 0 }, material: 0, mode: 4 }] }],
      materials: [{ name: 'valid_mat', pbrMetallicRoughness: {} }],
      buffers: [{ byteLength: pos.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    };
    mutate(gltf);
    return packGlb(gltf, pos);
  };

  assert.throws(
    () => inspectScultaGlbBuffer(makeSimpleGlb((g) => { g.materials[0].name = ''; })),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.UNNAMED_MATERIAL,
  );
  assert.throws(
    () => inspectScultaGlbBuffer(makeSimpleGlb((g) => { g.extensionsRequired = ['KHR_draco_mesh_compression']; })),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.UNSUPPORTED_GLB,
  );
  assert.throws(
    () => inspectScultaGlbBuffer(makeSimpleGlb((g) => { g.meshes[0].primitives[0].mode = 5; })),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.UNSUPPORTED_GLB,
  );
  assert.throws(
    () => inspectScultaGlbBuffer(makeSimpleGlb((g) => { g.accessors[0].sparse = { count: 1 }; })),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.UNSUPPORTED_GLB,
  );

  // Z-up model produces explicit warning
  const zupInfo = inspectScultaGlbBuffer(makeSimpleGlb((g) => { g.asset.extras = { sculta_yup: false }; }));
  assert.equal(zupInfo.sculta.yUp, false);
  assert.ok(zupInfo.warnings.some((w) => w.code === WARNING_CODES.ZUP_MODEL));
});

test('4. Bundled sample Sculta GLBs (showcase050.glb, nobita.glb & stage.glb) pass strict v1.0 contract', async () => {
  const showcase = await inspectScultaGlbFile(path.join(PKG_ROOT, 'dist', 'showcase050.glb'));
  assert.equal(showcase.sculta.isSculta, true);
  assert.equal(showcase.sculta.yUp, true);
  assert.equal(showcase.hasAnyUV, true);
  assert.equal(showcase.hasAnyVertexColors, true);
  assert.equal(showcase.instanceCount, 10);
  assert.equal(showcase.cameras.length, 1);
  assert.equal(showcase.cameras[0].name, 'sculta_hero');
  assert.deepEqual(showcase.cameras[0].up, [0, 1, 0]);
  assert.equal(showcase.lights.length, 2);
  assert.equal(showcase.lights[0].type, 'directional');
  assert.equal(showcase.lights[1].type, 'point');
  assert.equal(showcase.unassignedParts.length, 1);
  assert.equal(showcase.unassignedParts[0].partName, 'bare_pin');

  const nobita = await inspectScultaGlbFile(path.join(PKG_ROOT, 'dist', 'nobita.glb'));
  assert.ok(nobita.totalTriangles > 5000);
  assert.ok(nobita.materials.length >= 20);
  assert.equal(nobita.unassignedParts.length, 0);

  const stage = await inspectScultaGlbFile(path.join(PKG_ROOT, 'dist', 'stage.glb'));
  assert.ok(stage.totalTriangles > 100);
  assert.ok(stage.materials.length >= 5);

  // Real Three.js GLTFLoader round-trip on Sculta 0.5.0 showcase050.glb
  const rawBuf = await fsp.readFile(path.join(PKG_ROOT, 'dist', 'showcase050.glb'));
  const arrayBuf = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
  const loaded = await new Promise((resolve, reject) => new GLTFLoader().parse(arrayBuf, '', resolve, reject));
  const runtimeMatNames = new Set();
  let runtimeDirLights = 0;
  let runtimePointLights = 0;
  let cornerStudNodes = 0;
  loaded.scene.traverse((obj) => {
    if (obj.isDirectionalLight) runtimeDirLights++;
    if (obj.isPointLight) runtimePointLights++;
    if (obj.isMesh && obj.name.startsWith('corner_stud_')) cornerStudNodes++;
    if (obj.isMesh && obj.material) {
      const assoc = loaded.parser?.associations?.get(obj.material);
      if (Number.isInteger(assoc?.materials)) {
        const nm = loaded.parser?.json?.materials?.[assoc.materials]?.name?.trim();
        if (nm) runtimeMatNames.add(nm);
      }
    }
  });
  assert.deepEqual(
    [...runtimeMatNames].sort(),
    showcase.materials.map((m) => m.name).sort(),
    'Runtime Three.js GLTFLoader material names must match inspector 100%',
  );
  assert.equal(runtimeDirLights, 1);
  assert.equal(runtimePointLights, 1);
  assert.equal(cornerStudNodes, 4, 'showcase050.glb exports 4 shared-mesh corner_stud nodes');

  // Real Three.js GLTFLoader round-trip on fixture carrying EXT_mesh_gpu_instancing + COLOR_0 + transmission/IOR
  const instPos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const instCol = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
  const instTrans = new Float32Array([0, 0, 0, 2, 0, 0, 4, 0, 0]);
  const instBin = Buffer.concat([Buffer.from(instPos.buffer), Buffer.from(instCol.buffer), Buffer.from(instTrans.buffer)]);
  const fxBuf = packGlb({
    asset: { version: '2.0', generator: 'sculta-core 0.5', extras: { sculta_yup: true } },
    extensionsUsed: ['EXT_mesh_gpu_instancing', 'KHR_materials_transmission', 'KHR_materials_ior'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    materials: [{
      name: 'inst_glass',
      pbrMetallicRoughness: { baseColorFactor: [0.9, 0.95, 1, 1], roughnessFactor: 0.05, metallicFactor: 0 },
      extensions: {
        KHR_materials_transmission: { transmissionFactor: 0.85 },
        KHR_materials_ior: { ior: 1.52 },
      },
    }],
    nodes: [{
      name: 'InstancedGlass',
      mesh: 0,
      extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } },
    }],
    meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, material: 0, mode: 4 }] }],
    buffers: [{ byteLength: instBin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: instPos.byteLength },
      { buffer: 0, byteOffset: instPos.byteLength, byteLength: instCol.byteLength },
      { buffer: 0, byteOffset: instPos.byteLength + instCol.byteLength, byteLength: instTrans.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC4' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC3' },
    ],
  }, instBin);
  const fxArrayBuf = fxBuf.buffer.slice(fxBuf.byteOffset, fxBuf.byteOffset + fxBuf.byteLength);
  const fxLoaded = await new Promise((resolve, reject) => new GLTFLoader().parse(fxArrayBuf, '', resolve, reject));
  let fxInstancedCount = 0;
  let fxInstanceTotal = 0;
  let fxHasVColor = false;
  let fxTransmission = 0;
  fxLoaded.scene.traverse((obj) => {
    if (obj.isInstancedMesh) {
      fxInstancedCount++;
      fxInstanceTotal += obj.count;
    }
    if (obj.isMesh && obj.geometry?.attributes?.color) fxHasVColor = true;
    if (obj.isMesh && obj.material?.transmission) fxTransmission = obj.material.transmission;
  });
  assert.equal(fxInstancedCount, 1, 'EXT_mesh_gpu_instancing must load as THREE.InstancedMesh');
  assert.equal(fxInstanceTotal, 3, 'InstancedMesh count must match TRANSLATION accessor length');
  assert.equal(fxHasVColor, true, 'COLOR_0 vertex colors must survive GLTFLoader.parse');
  assert.ok(Math.abs(fxTransmission - 0.85) < 1e-4, 'KHR_materials_transmission must survive GLTFLoader.parse');
});

test('5. Explicit preset catalog integrity (zero heuristic guesser) & session recipe normalization', () => {
  const procGenerators = new Set(listProceduralMaterials());
  for (const presetId of Object.keys(MATERIAL_PRESETS)) {
    const procSpec = resolveMaterialPreset(presetId, { source: 'procedural' });
    const phSpec = resolveMaterialPreset(presetId, { source: 'polyhaven' });
    if (procSpec.procedural) {
      assert.ok(procGenerators.has(procSpec.procedural.type), `Preset "${presetId}" uses unknown procedural type "${procSpec.procedural.type}"`);
    }
    assert.equal(typeof phSpec.roughness, 'number');
  }

  assert.throws(
    () => resolveMaterialPreset('not_a_real_preset'),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.UNKNOWN_PRESET,
  );
  // Strict material source validation (no silent fallback to procedural)
  assert.throws(
    () => normalizeMaterialSource('typo', ERROR_CODES.INVALID_ARGS),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => resolveMaterialPreset('stone', { source: 'typo' }),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.INVALID_RECIPE,
  );
  assert.throws(
    () => parseInlineMaterials('painted_wall=plaster', 'typo'),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.INVALID_ARGS,
  );

  const parsedInline = parseInlineMaterials(['painted_wall=plaster', 'tinted_glass=glass'], 'procedural');
  assert.deepEqual(Object.keys(parsedInline), ['painted_wall', 'tinted_glass']);

  // Session recipe for direct Sculta 0.5.0 GLB inherits model camera & keeps model sun()
  const info = inspectScultaGlbBuffer(buildSculta050FixtureGlb(), 'sculta050.glb');
  const { sessionRecipe, effective } = buildSessionRecipe({
    rawRecipe: null,
    inspection: info,
    modelUrl: '/sculta050.glb',
    inlineMaterials: parsedInline,
  });

  assert.equal(effective.quality, 'fast');
  assert.equal(effective.width, QUALITY_PRESETS.fast.width);
  assert.equal(effective.samples, QUALITY_PRESETS.fast.samples);
  assert.equal(effective.resolution, DEFAULT_RESOLUTION);
  assert.equal(effective.camera, 'hero_cam');
  assert.equal(sessionRecipe.cameras.hero_cam.source, 'model');
  assert.equal(sessionRecipe.environments[effective.env]._explicitSun, false);

  // Unified materialSource precedence: per-material source > CLI --source > recipe.materialSource > procedural
  const phRecipeRun = buildSessionRecipe({
    rawRecipe: {
      model: '/sculta050.glb',
      materialSource: 'polyhaven',
      materials: {
        a_str: 'plaster',
        b_obj: { preset: 'stone' },
        c_pin: { preset: 'wood_plank', source: 'procedural' },
      },
    },
    inspection: info,
    modelUrl: '/sculta050.glb',
  });
  assert.ok(phRecipeRun.sessionRecipe.materials.a_str.polyhaven, 'String material must respect recipe.materialSource');
  assert.ok(phRecipeRun.sessionRecipe.materials.b_obj.polyhaven, 'Object material must respect recipe.materialSource');
  assert.ok(phRecipeRun.sessionRecipe.materials.c_pin.procedural, 'Per-material source must win over recipe.materialSource');

  const cliOverrideRun = buildSessionRecipe({
    rawRecipe: {
      model: '/sculta050.glb',
      materialSource: 'polyhaven',
      materials: {
        a_str: 'plaster',
        b_obj: { preset: 'stone' },
        c_pin: { preset: 'wood_plank', source: 'polyhaven' },
      },
    },
    inspection: info,
    modelUrl: '/sculta050.glb',
    materialSource: 'procedural',
  });
  assert.ok(cliOverrideRun.sessionRecipe.materials.a_str.procedural, 'CLI --source must override recipe.materialSource for string material');
  assert.ok(cliOverrideRun.sessionRecipe.materials.b_obj.procedural, 'CLI --source must override recipe.materialSource for object material');
  assert.ok(cliOverrideRun.sessionRecipe.materials.c_pin.polyhaven, 'Per-material source must win over CLI --source');

  // Explicit --env golden overrides model sun identically for direct .glb AND starter recipe with environment:"golden"
  const goldenDirect = buildSessionRecipe({
    rawRecipe: null,
    inspection: info,
    modelUrl: '/sculta050.glb',
    envKey: 'golden',
  });
  assert.equal(goldenDirect.effective.env, 'golden');
  assert.equal(goldenDirect.sessionRecipe.environments.golden._explicitSun, true);

  const goldenStarter = buildStarterRecipe(info, { modelUrl: '/sculta050.glb', environment: 'golden' });
  const goldenFromRecipe = buildSessionRecipe({
    rawRecipe: goldenStarter,
    inspection: info,
    modelUrl: '/sculta050.glb',
    envKey: 'golden',
  });
  assert.equal(goldenFromRecipe.effective.env, 'golden');
  assert.equal(
    goldenFromRecipe.sessionRecipe.environments.golden._explicitSun,
    goldenDirect.sessionRecipe.environments.golden._explicitSun,
    'Explicit --env must apply identical sun policy on both direct .glb and recipe inputs',
  );

  // Starter recipe validates resolution strictly and imports model camera
  assert.throws(
    () => buildStarterRecipe(info, { modelUrl: '/sculta050.glb', resolution: '8k' }),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.INVALID_ARGS,
  );
  const starter = buildStarterRecipe(info, { modelUrl: '/sculta050.glb' });
  assert.equal(starter.defaultCamera, 'hero_cam');
  assert.equal(starter.cameras, undefined);
});

test('6. Recipe validation covers full lights fields, material fields, shorthand defaultEnvironment, presets, and model cross-checks', () => {
  const info = inspectScultaGlbBuffer(buildSculta050FixtureGlb(), 'sculta050.glb');
  const good = validateRecipe(
    {
      model: '/sculta050.glb',
      resolution: '1k',
      environment: 'studio',
      defaultEnvironment: 'studio',
      lights: [
        { type: 'point', position: [1, 2, 3], color: [1, 0.9, 0.8], intensity: 10, distance: 8, decay: 2, enabled: true },
        { type: 'spot', position: [0, 4, 2], target: [0, 0, 0], angleDeg: 45, penumbra: 0.4, radius: 0.2 },
        { type: 'rect', position: [0, 3, 4], target: [0, 1, 0], width: 2, height: 1, visibleToCameraRays: false },
      ],
      materials: {
        painted_wall: {
          preset: 'plaster',
          tint: [0.95, 0.92, 0.88],
          emissive: [0.05, 0.04, 0.02],
          emissiveIntensity: 0.5,
          roughness: 0.85,
          metalness: 0.0,
          normalScale: 0.8,
          tileSizeMeters: 2.0,
          uvRotateDeg: 15,
          vertexColors: false,
          ior: 1.5,
          thickness: 0.05,
        },
        typo_mat: 'brass',
      },
    },
    { glbInspection: info },
  );
  assert.equal(good.valid, true);
  assert.equal(good.unmatchedInModel.length, 1); // tinted_glass
  assert.deepEqual(good.unusedInRecipe, ['typo_mat']);
  assert.equal(good.unassignedParts.length, 1);

  // Shorthand environment with mismatched defaultEnvironment must fail validation
  const badShorthandEnv = validateRecipe({
    model: '/sculta050.glb',
    environment: 'studio',
    defaultEnvironment: 'bogus',
  });
  assert.equal(badShorthandEnv.valid, false);
  assert.ok(badShorthandEnv.errors.some((e) => e.message.includes('defaultEnvironment')));

  // Traversal model path escaping workspaceRoot must fail with ERR_PATH_OUTSIDE_ROOT
  const escapeModel = validateRecipe(
    { model: '../../../outside.glb' },
    { workspaceRoot: PKG_ROOT },
  );
  assert.equal(escapeModel.valid, false);
  assert.equal(escapeModel.errors[0].code, ERROR_CODES.PATH_OUTSIDE_ROOT);

  const bad = validateRecipe({
    model: '/sculta050.glb',
    resolution: '8k',
    environment: 'bogus_env',
    lights: [
      { type: 'spot', decay: 'bad', angleDeg: -10, penumbra: 2, enabled: 'yes' },
      { type: 'rect', width: 0, height: -2 },
    ],
    materials: {
      painted_wall: { preset: 'unknown_preset' },
      bad_fields: {
        tint: 'red',
        emissive: [1, 0],
        roughness: 5,
        metalness: -0.2,
        emissiveIntensity: -1,
        normalScale: -0.5,
        tileSizeMeters: 0,
        ior: 0.5,
        thickness: -0.1,
        vertexColors: 'yes',
      },
    },
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.message.includes('resolution')));
  assert.ok(bad.errors.some((e) => e.code === ERROR_CODES.UNKNOWN_PRESET));
  assert.ok(bad.errors.some((e) => e.message.includes('decay')));
  assert.ok(bad.errors.some((e) => e.message.includes('angleDeg')));
  assert.ok(bad.errors.some((e) => e.message.includes('penumbra')));
  assert.ok(bad.errors.some((e) => e.message.includes('width')));
  for (const field of ['tint', 'emissive', 'roughness', 'metalness', 'emissiveIntensity', 'normalScale', 'tileSizeMeters', 'ior', 'thickness', 'vertexColors']) {
    assert.ok(
      bad.errors.some((e) => e.code === ERROR_CODES.INVALID_RECIPE && e.message.includes('bad_fields') && e.message.includes(field)),
      `Expected ERR_INVALID_RECIPE mentioning bad_fields.${field}`,
    );
  }
});

test('7. Single unified cache rule: OIDN & Poly Haven strict offline verification with 0 network calls', async () => {
  assert.equal(DEFAULT_RESOLUTION, '1k');
  assert.equal(getEffectiveResolution({}, undefined), '1k');
  assert.equal(getEffectiveResolution({ resolution: '2k' }, undefined), '2k');
  assert.equal(getEffectiveResolution({ resolution: '2k' }, '1k'), '1k');
  assert.equal(getOidnWeightUrl(), `/sculta-lookdev/cache/oidn/${OIDN_WEIGHT_FILE}`);
  assert.equal(
    getPolyhavenAssetUrl('textures', 'painted_plaster_wall', '1k', 'diffuse.jpg'),
    '/sculta-lookdev/cache/polyhaven/textures/painted_plaster_wall/1k/diffuse.jpg',
  );

  const tmpPkg = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-cache-'));
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls++;
    throw new Error('Network must never be called in offline mode');
  };

  try {
    // 7a. OIDN missing -> ERR_CACHE_MISSING, 0 fetches
    await assert.rejects(
      () => ensureOidnWeights(tmpPkg, { offline: true, fetchImpl: mockFetch }),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.CACHE_MISSING,
    );
    assert.equal(fetchCalls, 0);

    // 7b. OIDN truncated (50 KB) -> ERR_CACHE_CORRUPT, 0 fetches
    const oidnPath = getOidnWeightPath(tmpPkg);
    await fsp.mkdir(path.dirname(oidnPath), { recursive: true });
    await fsp.writeFile(oidnPath, Buffer.alloc(50_000, 0xaa));
    await assert.rejects(
      () => ensureOidnWeights(tmpPkg, { offline: true, fetchImpl: mockFetch }),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.CACHE_CORRUPT,
    );
    assert.equal(fetchCalls, 0);

    // 7c. OIDN wrong SHA-256 (150 KB) -> ERR_CACHE_CORRUPT, 0 fetches
    await fsp.writeFile(oidnPath, Buffer.alloc(150_000, 0xbb));
    await assert.rejects(
      () => ensureOidnWeights(tmpPkg, { offline: true, fetchImpl: mockFetch }),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.CACHE_CORRUPT,
    );
    assert.equal(fetchCalls, 0);

    // 7d. Poly Haven valid cached 1k texture + HDRI -> PASS offline & returns unified cache URLs
    const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11)]);
    const fakeHdr = Buffer.concat([Buffer.from('#?RADIANCE\n\n', 'ascii'), Buffer.alloc(64, 0x22)]);
    assert.equal(verifyMagicBytes(fakeJpg, '.jpg'), true);
    assert.equal(verifyMagicBytes(fakeHdr, '.hdr'), true);
    assert.equal(verifyMagicBytes(Buffer.from('<html>404</html>'), '.jpg'), false);

    const texDir = getPolyhavenAssetDir(tmpPkg, 'textures', 'demo_wall', '1k');
    await fsp.mkdir(texDir, { recursive: true });
    await fsp.writeFile(path.join(texDir, 'diffuse.jpg'), fakeJpg);
    await fsp.writeFile(
      path.join(texDir, 'manifest.json'),
      JSON.stringify({
        id: 'demo_wall',
        resolution: '1k',
        files: { diffuse: 'diffuse.jpg' },
        sha256: { diffuse: sha256Hex(fakeJpg) },
      }),
    );

    const hdrDir = getPolyhavenAssetDir(tmpPkg, 'hdris', 'demo_sky', '1k');
    await fsp.mkdir(hdrDir, { recursive: true });
    await fsp.writeFile(path.join(hdrDir, 'demo_sky_1k.hdr'), fakeHdr);
    await fsp.writeFile(
      path.join(hdrDir, 'manifest.json'),
      JSON.stringify({
        id: 'demo_sky',
        resolution: '1k',
        file: 'demo_sky_1k.hdr',
        sha256: sha256Hex(fakeHdr),
      }),
    );

    const recipe = {
      materials: { wall: { polyhaven: 'demo_wall' } },
      environments: { day: { polyhaven: 'demo_sky' } },
    };

    const resolved = await resolveRecipeAssets(tmpPkg, recipe, '1k', { offline: true, fetchImpl: mockFetch });
    assert.equal(resolved.textures.demo_wall.urls.diffuse, '/sculta-lookdev/cache/polyhaven/textures/demo_wall/1k/diffuse.jpg');
    assert.equal(resolved.hdris.demo_sky.url, '/sculta-lookdev/cache/polyhaven/hdris/demo_sky/1k/demo_sky_1k.hdr');
    assert.equal(fetchCalls, 0);

    // 7e. Legacy manifest without sha256 rejected strictly in offline mode
    await fsp.writeFile(
      path.join(texDir, 'manifest.json'),
      JSON.stringify({ id: 'demo_wall', resolution: '1k', files: { diffuse: 'diffuse.jpg' } }),
    );
    await assert.rejects(
      () => resolveRecipeAssets(tmpPkg, recipe, '1k', { offline: true, fetchImpl: mockFetch }),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.CACHE_CORRUPT,
    );
    assert.equal(fetchCalls, 0);

    // 7f. Poly Haven fallback order prefers 2k over 1k when 4k is unavailable, and emits WARN_RESOLUTION_FALLBACK
    assert.deepEqual(buildResolutionOrder('4k'), ['4k', '2k', '1k']);
    assert.deepEqual(buildResolutionOrder('2k'), ['2k', '1k']);
    assert.deepEqual(buildResolutionOrder('1k'), ['1k', '2k']);

    const mockFallbackFetch = async (url) => {
      if (url.endsWith('/files/demo_no4k')) {
        return {
          ok: true,
          json: async () => ({
            Diffuse: {
              '1k': { jpg: { url: 'https://example.test/diff_1k.jpg' } },
              '2k': { jpg: { url: 'https://example.test/diff_2k.jpg' } },
            },
          }),
        };
      }
      if (url === 'https://example.test/diff_2k.jpg') {
        return { ok: true, arrayBuffer: async () => fakeJpg };
      }
      throw new Error(`Unexpected URL fetched: ${url}`);
    };
    const fbResolved = await resolveRecipeAssets(
      tmpPkg,
      { materials: { wall: { polyhaven: 'demo_no4k' } }, environments: {} },
      '4k',
      { offline: false, fetchImpl: mockFallbackFetch },
    );
    assert.equal(fbResolved.textures.demo_no4k.sourceResolution, '2k', '4k fallback must pick 2k before 1k');
    assert.equal(fbResolved.textures.demo_no4k.downgraded, true);
    assert.ok(
      fbResolved.warnings.some((w) => w.code === WARNING_CODES.RESOLUTION_FALLBACK),
      'Resolution downgrade must emit WARN_RESOLUTION_FALLBACK',
    );
  } finally {
    await fsp.rm(tmpPkg, { recursive: true, force: true });
  }
});

test('8. Metric Box UV projection modes (auto, box, keep)', () => {
  const makeBoxMesh = (withUV) => {
    const geom = new THREE.BoxGeometry(2, 2, 2);
    if (!withUV) geom.deleteAttribute('uv');
    return new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
  };

  const mAutoWithUv = makeBoxMesh(true);
  const origU0 = mAutoWithUv.geometry.attributes.uv.getX(0);
  const r1 = applyMetricBoxUVs(THREE, mAutoWithUv, 2.0, 0, 'auto');
  assert.equal(r1.modeApplied, 'kept');
  assert.equal(mAutoWithUv.geometry.attributes.uv.getX(0), origU0);

  const mAutoNoUv = makeBoxMesh(false);
  const r2 = applyMetricBoxUVs(THREE, mAutoNoUv, 2.0, 0, 'auto');
  assert.equal(r2.modeApplied, 'box');
  assert.ok(mAutoNoUv.geometry.attributes.uv.count > 0);

  const mForceBox = makeBoxMesh(true);
  const r3 = applyMetricBoxUVs(THREE, mForceBox, 2.0, 0, 'box');
  assert.equal(r3.modeApplied, 'box');

  const mKeepNoUv = makeBoxMesh(false);
  const r4 = applyMetricBoxUVs(THREE, mKeepNoUv, 2.0, 0, 'keep');
  assert.equal(r4.modeApplied, 'skipped');
  assert.equal(mKeepNoUv.geometry.attributes.uv, undefined);

  // Cylindrical projection on a 32-segment cylinder: zero NaNs, seamless wraparound triangles, planar caps
  const cylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1.4, 32, 2);
  cylGeo.deleteAttribute('uv');
  const cylMesh = new THREE.Mesh(cylGeo, new THREE.MeshStandardMaterial());
  const rCyl = applyMetricBoxUVs(THREE, cylMesh, 0.5, 0, 'cylindrical');
  assert.equal(rCyl.modeApplied, 'cylindrical');
  const cylUv = cylMesh.geometry.attributes.uv;
  const cylPos = cylMesh.geometry.attributes.position;
  assert.ok(cylUv && cylUv.count === cylPos.count);
  const cylRepeats = Math.max(1, Math.round(2 * Math.PI * 0.5 / 0.5));
  for (let i = 0; i < cylUv.count; i += 3) {
    const u0 = cylUv.getX(i), u1 = cylUv.getX(i + 1), u2 = cylUv.getX(i + 2);
    const v0 = cylUv.getY(i), v1 = cylUv.getY(i + 1), v2 = cylUv.getY(i + 2);
    assert.ok([u0, u1, u2, v0, v1, v2].every(Number.isFinite), 'Cylindrical UV must be finite');
    const spanU = Math.max(u0, u1, u2) - Math.min(u0, u1, u2);
    assert.ok(
      spanU <= cylRepeats * 0.5 + 1e-4,
      `Cylindrical seam stretch detected on triangle ${i / 3}: spanU=${spanU} > ${cylRepeats * 0.5}`,
    );
  }

  // Spherical projection on a 32x16 sphere: zero NaNs, zero seam-wrap stretch, stabilized polar triangles
  const sphGeo = new THREE.SphereGeometry(0.6, 32, 16);
  sphGeo.deleteAttribute('uv');
  const sphMesh = new THREE.Mesh(sphGeo, new THREE.MeshStandardMaterial());
  const rSph = applyMetricBoxUVs(THREE, sphMesh, 0.5, 0, 'spherical');
  assert.equal(rSph.modeApplied, 'spherical');
  const sphUv = sphMesh.geometry.attributes.uv;
  assert.ok(sphUv && sphUv.count === sphMesh.geometry.attributes.position.count);
  const sphRepeats = Math.max(1, Math.round(2 * Math.PI * 0.6 / 0.5));
  for (let i = 0; i < sphUv.count; i += 3) {
    const u0 = sphUv.getX(i), u1 = sphUv.getX(i + 1), u2 = sphUv.getX(i + 2);
    const v0 = sphUv.getY(i), v1 = sphUv.getY(i + 1), v2 = sphUv.getY(i + 2);
    assert.ok([u0, u1, u2, v0, v1, v2].every(Number.isFinite), 'Spherical UV must be finite');
    const spanU = Math.max(u0, u1, u2) - Math.min(u0, u1, u2);
    assert.ok(
      spanU <= sphRepeats * 0.5 + 1e-4,
      `Spherical seam stretch detected on triangle ${i / 3}: spanU=${spanU} > ${sphRepeats * 0.5}`,
    );
  }
});

test('9. Workspace path confinement & local studio /__session HTTP server', async () => {
  assert.equal(isInsideDir(PKG_ROOT, path.join(PKG_ROOT, 'dist', 'nobita.glb')), true);
  assert.equal(isInsideDir(PKG_ROOT, path.resolve(PKG_ROOT, '..')), false);
  assert.throws(
    () => toWorkspaceUrlPath(PKG_ROOT, path.resolve(PKG_ROOT, '..', 'outside.glb')),
    (err) => err instanceof LookdevError && err.code === ERROR_CODES.PATH_OUTSIDE_ROOT,
  );
  if (process.platform === 'win32') {
    assert.throws(
      () => toWorkspaceUrlPath('C:\\workspace', 'D:\\other\\model.glb'),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.PATH_OUTSIDE_ROOT,
    );
  }

  const fakeSession = { recipe: { name: 'test-session' }, resolvedAssets: { textures: {}, hdris: {} }, oidnUrl: '/sculta-lookdev/cache/oidn/rt_hdr_alb_nrm.tza' };
  const srv = createStudioServer({
    workspaceRoot: PKG_ROOT,
    getSession: (id) => (id === 'ok1' ? fakeSession : null),
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const rOk = await fetch(`http://127.0.0.1:${port}/__session?id=ok1`);
    assert.equal(rOk.status, 200);
    assert.deepEqual(await rOk.json(), fakeSession);

    const r404 = await fetch(`http://127.0.0.1:${port}/__session?id=nope`);
    assert.equal(r404.status, 404);

    const rStudio = await fetch(`http://127.0.0.1:${port}/sculta-lookdev/studio/index.html`);
    assert.equal(rStudio.status, 200);

    // All 4 allowlisted browser dependencies resolve cleanly (supports hoisted npm install layouts)
    for (const depUrl of [
      '/sculta-lookdev/node_modules/three/build/three.webgpu.js',
      '/sculta-lookdev/node_modules/three-mesh-bvh/src/index.js',
      '/sculta-lookdev/node_modules/three-gpu-pathtracer/src/index.js',
      '/sculta-lookdev/node_modules/oidn-webgpu/dist/oidn.js',
    ]) {
      const rDep = await fetch(`http://127.0.0.1:${port}${depUrl}`);
      assert.equal(rDep.status, 200, `Expected HTTP 200 for ${depUrl}`);
    }

    // Non-allowlisted node_modules package must be blocked
    const rBlockedDep = await fetch(`http://127.0.0.1:${port}/sculta-lookdev/node_modules/unlisted-pkg/index.js`);
    assert.equal(rBlockedDep.status, 403);

    // Raw HTTP path traversal (../ and %2e%2e) must return 403
    const rawStatus = (rawPath) => new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      sock.on('data', (d) => { data += d.toString('utf8'); });
      sock.on('end', () => resolve(data.split('\r\n')[0]));
      sock.on('error', reject);
    });
    assert.ok((await rawStatus('/../../package.json')).includes(' 403 '));
    assert.ok((await rawStatus('/%2e%2e/%2e%2e/package.json')).includes(' 403 '));
    assert.ok((await rawStatus('/sculta-lookdev/../../package.json')).includes(' 403 '));
  } finally {
    srv.close();
  }
});

test('10. CLI unified --json contract across presets, inspect, init, validate, and error paths', async () => {
  const runCli = async (args) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd: PKG_ROOT });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (err) {
      return { code: err.code || 1, json: JSON.parse(err.stdout) };
    }
  };

  const presetsRes = await runCli(['presets', '--json']);
  assert.equal(presetsRes.code, 0);
  assert.equal(presetsRes.json.ok, true);
  assert.equal(presetsRes.json.command, 'presets');
  assert.ok(presetsRes.json.data.materials.length >= 15);
  assert.equal(presetsRes.json.data.environments.length, Object.keys(ENVIRONMENT_PRESETS).length);

  const inspectRes = await runCli(['inspect', 'dist/stage.glb', '--json']);
  assert.equal(inspectRes.code, 0);
  assert.equal(inspectRes.json.ok, true);
  assert.equal(inspectRes.json.command, 'inspect');
  assert.ok(inspectRes.json.data.materials.length >= 5);

  const tmpRecipe = path.join(os.tmpdir(), `sculta-lookdev-init-${Date.now()}.json`);
  try {
    const initRes = await runCli([
      'init', 'dist/stage.glb',
      '--out', tmpRecipe,
      '--mat', 'gear=brushed_steel',
      '--json',
    ]);
    assert.equal(initRes.code, 0);
    assert.equal(initRes.json.ok, true);
    assert.equal(initRes.json.data.resolution, '1k');
    assert.deepEqual(initRes.json.data.boundMaterials, ['gear']);

    const valRes = await runCli(['validate', tmpRecipe, '--root', PKG_ROOT, '--json']);
    assert.equal(valRes.code, 0);
    assert.equal(valRes.json.ok, true);
    assert.equal(valRes.json.data.valid, true);
  } finally {
    fs.rmSync(tmpRecipe, { force: true });
  }

  const nobitaVal = await runCli(['validate', 'recipes/nobita.lookdev.json', '--json']);
  assert.equal(nobitaVal.code, 0);
  assert.equal(nobitaVal.json.ok, true);
  assert.equal(nobitaVal.json.data.resolution, '1k');

  const notFoundRes = await runCli(['inspect', 'dist/does_not_exist.glb', '--json']);
  assert.notEqual(notFoundRes.code, 0);
  assert.equal(notFoundRes.json.ok, false);
  assert.equal(notFoundRes.json.error.code, ERROR_CODES.FILE_NOT_FOUND);
  assert.ok(notFoundRes.json.error.hint);

  const badPresetRes = await runCli(['init', 'dist/stage.glb', '--mat', 'gear=nonexistent_preset', '--json']);
  assert.notEqual(badPresetRes.code, 0);
  assert.equal(badPresetRes.json.ok, false);
  assert.equal(badPresetRes.json.error.code, ERROR_CODES.UNKNOWN_PRESET);
  assert.ok(badPresetRes.json.error.hint);

  // init --res 8k must fail with ERR_INVALID_ARGS and NOT create output file
  const badResOut = path.join(os.tmpdir(), `sculta-lookdev-badres-${Date.now()}.json`);
  const badResCli = await runCli(['init', 'dist/stage.glb', '--res', '8k', '--out', badResOut, '--json']);
  assert.notEqual(badResCli.code, 0);
  assert.equal(badResCli.json.ok, false);
  assert.equal(badResCli.json.error.code, ERROR_CODES.INVALID_ARGS);
  assert.equal(fs.existsSync(badResOut), false, 'init --res 8k must not write a file');

  // init --source bogus must fail with ERR_INVALID_ARGS
  const badSrcCli = await runCli(['init', 'dist/stage.glb', '--source', 'bogus', '--json']);
  assert.notEqual(badSrcCli.code, 0);
  assert.equal(badSrcCli.json.ok, false);
  assert.equal(badSrcCli.json.error.code, ERROR_CODES.INVALID_ARGS);

  // validate on recipe with invalid material tint must fail with ERR_INVALID_RECIPE
  const badMatRecipe = path.join(os.tmpdir(), `sculta-lookdev-badmat-${Date.now()}.json`);
  try {
    await fsp.writeFile(
      badMatRecipe,
      JSON.stringify({ model: '/dist/stage.glb', materials: { gear: { tint: 'red' } } }),
      'utf8',
    );
    const badMatVal = await runCli(['validate', badMatRecipe, '--root', PKG_ROOT, '--json']);
    assert.notEqual(badMatVal.code, 0);
    assert.equal(badMatVal.json.ok, false);
    assert.equal(badMatVal.json.error.code, ERROR_CODES.INVALID_RECIPE);
  } finally {
    fs.rmSync(badMatRecipe, { force: true });
  }
});

test('12. FIX-1..FIX-4 contracts: merged --mat coverage, mutually exclusive environment(s), ERR_ASSET_FETCH, strict flags & material field whitelist', async () => {
  // 12a. Drift guard: every `spec.<field>` read in lib/engine/studio-engine.mjs must be in VALID_MATERIAL_FIELDS
  const engineSrc = await fsp.readFile(path.join(PKG_ROOT, 'lib', 'engine', 'studio-engine.mjs'), 'utf8');
  const engineSpecFields = new Set([...engineSrc.matchAll(/spec\??\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  const allowedFieldSet = new Set(VALID_MATERIAL_FIELDS);
  for (const field of engineSpecFields) {
    assert.ok(
      allowedFieldSet.has(field),
      `lib/engine/studio-engine.mjs reads spec.${field}, which is missing from VALID_MATERIAL_FIELDS`,
    );
  }

  // 12b. FIX-1: recipe + CLI --mat covering all 5 model materials must NOT emit stale WARN_UNMATCHED_MATERIAL
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-fix1234-'));
  try {
    const partialRecipePath = path.join(tmpDir, 'partial.json');
    await fsp.writeFile(
      partialRecipePath,
      JSON.stringify({
        model: '/dist/showcase050.glb',
        environment: 'studio',
        materials: { pedestal: { preset: 'stone' } },
      }),
      'utf8',
    );

    const sessAllCovered = await prepareSession({
      inputPath: partialRecipePath,
      root: PKG_ROOT,
      matFlag: 'gear_body=brushed_steel,glass_dome=glass,accent_ring=brass,gradient_orb=ceramic',
      denoise: false,
    });
    assert.equal(
      sessAllCovered.warnings.some((w) => w.code === WARNING_CODES.UNMATCHED_MATERIAL),
      false,
      `Expected 0 WARN_UNMATCHED_MATERIAL when recipe + --mat cover all model materials, got: ${JSON.stringify(sessAllCovered.warnings)}`,
    );
    assert.ok(
      sessAllCovered.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART && w.message.includes('bare_pin')),
      'Bare unassigned part bare_pin must still emit WARN_UNASSIGNED_PART',
    );

    // Partial coverage emits exactly ONE WARN_UNMATCHED_MATERIAL covering only the remaining uncovered materials
    const sessPartial = await prepareSession({
      inputPath: partialRecipePath,
      root: PKG_ROOT,
      matFlag: 'gear_body=brushed_steel',
      denoise: false,
    });
    const unmatchedWarns = sessPartial.warnings.filter((w) => w.code === WARNING_CODES.UNMATCHED_MATERIAL);
    assert.equal(unmatchedWarns.length, 1);
    assert.ok(!unmatchedWarns[0].message.includes('gear_body'), 'CLI-covered gear_body must not appear in WARN_UNMATCHED_MATERIAL');
    assert.ok(unmatchedWarns[0].message.includes('glass_dome'), 'Uncovered glass_dome must appear in WARN_UNMATCHED_MATERIAL');

    // Recipe path + typo in CLI --mat must emit WARN_UNUSED_RECIPE_MATERIAL
    const sessTypoCli = await prepareSession({
      inputPath: partialRecipePath,
      root: PKG_ROOT,
      matFlag: 'ghost_material=stone',
      denoise: false,
    });
    assert.ok(
      sessTypoCli.warnings.some((w) => w.code === WARNING_CODES.UNUSED_RECIPE_MATERIAL && w.message.includes('ghost_material')),
      'Recipe path must warn when CLI --mat references nonexistent material',
    );

    // 12c. FIX-2: mutually exclusive `environment` + `environments` must fail validation and session build
    const conflictRecipe = {
      model: '/dist/showcase050.glb',
      environment: 'daylight',
      environments: { b: { preset: 'golden' } },
    };
    const conflictVal = validateRecipe(conflictRecipe, { workspaceRoot: PKG_ROOT });
    assert.equal(conflictVal.valid, false);
    assert.equal(conflictVal.errors[0].code, ERROR_CODES.INVALID_RECIPE);
    assert.ok(conflictVal.errors[0].message.includes('environment') && conflictVal.errors[0].message.includes('environments'));

    const showcaseInfo = await inspectScultaGlbFile(path.join(PKG_ROOT, 'dist', 'showcase050.glb'));
    assert.throws(
      () => buildSessionRecipe({ rawRecipe: conflictRecipe, inspection: showcaseInfo, modelUrl: '/dist/showcase050.glb' }),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.INVALID_RECIPE,
    );

    // 12d. FIX-3: Poly Haven HTTP 404 / network error throws ERR_ASSET_FETCH (never ERR_RENDER_FAILED)
    const mock404Fetch = async () => ({ ok: false, status: 404 });
    await assert.rejects(
      () => resolveRecipeAssets(
        tmpDir,
        { materials: { wall: { polyhaven: 'nonexistent_asset_zz' } }, environments: {} },
        '1k',
        { offline: false, fetchImpl: mock404Fetch },
      ),
      (err) =>
        err instanceof LookdevError &&
        err.code === ERROR_CODES.ASSET_FETCH_FAILED &&
        err.message.includes('404') &&
        err.message.includes('nonexistent_asset_zz'),
    );

    const mockNetFail = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(
      () => resolveRecipeAssets(
        tmpDir,
        { materials: { wall: { polyhaven: 'painted_plaster_wall' } }, environments: {} },
        '1k',
        { offline: false, fetchImpl: mockNetFail },
      ),
      (err) => err instanceof LookdevError && err.code === ERROR_CODES.ASSET_FETCH_FAILED && err.message.includes('ECONNRESET'),
    );

    // 12e. FIX-4: Unknown material fields rejected by validateRecipe
    const typoMatVal = validateRecipe({
      model: '/dist/showcase050.glb',
      materials: { pedestal: { preset: 'stone', roughnes: 0.2, bogus: true } },
    });
    assert.equal(typoMatVal.valid, false);
    assert.ok(typoMatVal.errors.some((e) => e.code === ERROR_CODES.INVALID_RECIPE && e.message.includes('pedestal') && e.message.includes('roughnes')));
    assert.ok(typoMatVal.errors.some((e) => e.code === ERROR_CODES.INVALID_RECIPE && e.message.includes('pedestal') && e.message.includes('bogus')));

    // 12f. FIX-4: Unknown CLI flags rejected with ERR_INVALID_ARGS (both --jsno and --qualiyt --json)
    const runRawCli = async (args) => {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd: PKG_ROOT });
        return { code: 0, stdout, stderr };
      } catch (err) {
        return { code: err.code || 1, stdout: err.stdout || '', stderr: err.stderr || '' };
      }
    };
    const badFlagPlain = await runRawCli(['inspect', 'dist/showcase050.glb', '--jsno']);
    assert.notEqual(badFlagPlain.code, 0);
    assert.ok(badFlagPlain.stderr.includes('ERR_INVALID_ARGS') && badFlagPlain.stderr.includes('--jsno'));

    const badFlagJson = await runRawCli(['render', 'dist/showcase050.glb', '--qualiyt', 'fast', '--json']);
    assert.notEqual(badFlagJson.code, 0);
    const parsedBadFlag = JSON.parse(badFlagJson.stdout);
    assert.equal(parsedBadFlag.ok, false);
    assert.equal(parsedBadFlag.error.code, ERROR_CODES.INVALID_ARGS);
    assert.ok(parsedBadFlag.error.message.includes('--qualiyt'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('11. Unconditional WARN_UNASSIGNED_PART contract & serve --json startup output', async () => {
  // Direct GLB prepareSession emits WARN_UNASSIGNED_PART even WITHOUT --mat
  const sessBare = await prepareSession({
    inputPath: path.join(PKG_ROOT, 'dist', 'showcase050.glb'),
    denoise: false,
  });
  assert.ok(
    sessBare.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART && w.message.includes('bare_pin')),
    `Expected WARN_UNASSIGNED_PART for bare_pin without --mat, got: ${JSON.stringify(sessBare.warnings)}`,
  );

  // Direct GLB with typo --mat emits BOTH WARN_UNASSIGNED_PART and WARN_UNUSED_RECIPE_MATERIAL
  const sessTypo = await prepareSession({
    inputPath: path.join(PKG_ROOT, 'dist', 'showcase050.glb'),
    matFlag: 'nope=stone',
    denoise: false,
  });
  assert.ok(sessTypo.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART));
  assert.ok(sessTypo.warnings.some((w) => w.code === WARNING_CODES.UNUSED_RECIPE_MATERIAL));

  // Find a free port and test `serve --json`
  const freePort = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

  const child = spawn(
    process.execPath,
    [CLI_PATH, 'serve', 'dist/stage.glb', '--port', String(freePort), '--no-denoise', '--offline', '--json'],
    { cwd: PKG_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  try {
    const parsed = await new Promise((resolve, reject) => {
      let buf = '';
      let errBuf = '';
      const timer = setTimeout(() => reject(new Error(`serve --json timed out. stdout=${buf} stderr=${errBuf}`)), 10000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        try {
          const obj = JSON.parse(buf);
          clearTimeout(timer);
          resolve(obj);
        } catch {
          // Wait for complete JSON payload
        }
      });
      child.stderr.on('data', (chunk) => { errBuf += chunk.toString('utf8'); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`serve --json exited early (code=${code}): stdout=${buf} stderr=${errBuf}`));
      });
    });

    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'serve');
    assert.equal(parsed.data.url, `http://127.0.0.1:${freePort}/`);
    assert.ok(Array.isArray(parsed.warnings));

    const probe = await fetch(parsed.data.url, { redirect: 'manual' });
    assert.equal(probe.status, 302);
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', resolve);
    });
  }
});

test('13. v1.1.0 Preview Upgrade: 28 presets, 10 environments, new procedural generators, PBR fields, cyclorama & --backdrop', async () => {
  // 13a. Expanded preset & environment catalog counts and shared enum visibility
  assert.equal(Object.keys(MATERIAL_PRESETS).length, 28);
  assert.equal(Object.keys(ENVIRONMENT_PRESETS).length, 10);
  assert.deepEqual(VALID_UV_MODES, ['auto', 'box', 'cylindrical', 'spherical', 'keep']);
  assert.deepEqual(VALID_BACKDROP_STYLES, ['none', 'plane', 'cyclorama']);

  // 13b. Every procedural texture generator (incl. marble, leather, weave) produces valid DataTextures
  const generators = listProceduralMaterials();
  for (const name of ['marble', 'leather', 'weave', 'stucco', 'terracotta_tile', 'cedar_wood', 'concrete', 'granite', 'pebbles', 'grass', 'brushed_metal']) {
    assert.ok(generators.includes(name), `Missing procedural generator: ${name}`);
    const set = generateProceduralPbrSet(THREE, { type: name }, 16);
    assert.ok(set.map?.image?.data?.length === 16 * 16 * 4);
    assert.ok(set.normalMap?.image?.data?.length === 16 * 16 * 4);
    assert.ok(set.roughnessMap?.image?.data?.length === 16 * 16 * 4);
  }

  // 13c. Strict validation of new PBR fields (sheen, anisotropy, attenuation) + groundBackdrop + proceduralStudio
  const validNewFields = validateRecipe({
    model: '/dist/showcase050.glb',
    uvMode: 'cylindrical',
    render: {
      groundBackdrop: { enabled: true, style: 'cyclorama', size: 12, roughness: 0.85, color: [0.85, 0.85, 0.87] },
    },
    environments: {
      custom_studio: { proceduralStudio: { style: 'dark' } },
    },
    materials: {
      accent_ring: {
        preset: 'copper',
        uvMode: 'cylindrical',
        anisotropy: 0.45,
        anisotropyRotation: 0.5,
      },
      gradient_orb: {
        preset: 'velvet',
        uvMode: 'spherical',
        sheen: 0.9,
        sheenRoughness: 0.4,
        sheenColor: [0.6, 0.7, 0.85],
      },
      glass_dome: {
        preset: 'tinted_glass',
        attenuationColor: [0.4, 0.8, 0.7],
        attenuationDistance: 0.5,
      },
    },
  }, { workspaceRoot: PKG_ROOT });
  assert.equal(validNewFields.valid, true, `Expected valid recipe, got errors: ${JSON.stringify(validNewFields.errors)}`);

  const badNewFields = validateRecipe({
    model: '/dist/showcase050.glb',
    render: {
      groundBackdrop: { enabled: 'yes', style: 'dome', size: -1, roughness: 2, color: [1, 2] },
    },
    environments: {
      bad_studio: { proceduralStudio: { style: 'neon' } },
    },
    materials: {
      m1: {
        sheen: 1.5,
        sheenRoughness: -0.1,
        sheenColor: 'white',
        anisotropy: 2,
        anisotropyRotation: 'bad',
        attenuationColor: [1, 0],
        attenuationDistance: 0,
      },
    },
  });
  assert.equal(badNewFields.valid, false);
  for (const needle of ['groundBackdrop.enabled', 'groundBackdrop.style', 'groundBackdrop.size', 'groundBackdrop.roughness', 'groundBackdrop.color', 'proceduralStudio.style', 'sheen', 'sheenRoughness', 'sheenColor', 'anisotropy', 'anisotropyRotation', 'attenuationColor', 'attenuationDistance']) {
    assert.ok(
      badNewFields.errors.some((e) => e.message.includes(needle)),
      `Expected validation error mentioning "${needle}", got: ${JSON.stringify(badNewFields.errors)}`,
    );
  }

  // 13d. Built-in recipes/showcase050.studio.json validates cleanly & prepares cyclorama session with studio_softbox color
  const studioRecipePath = path.join(PKG_ROOT, 'recipes', 'showcase050.studio.json');
  const studioSession = await prepareSession({
    inputPath: studioRecipePath,
    denoise: false,
    offline: true,
  });
  assert.equal(studioSession.effective.env, 'softbox');
  assert.equal(studioSession.effective.backdrop, 'cyclorama');
  assert.equal(studioSession.effective.camera, 'sculta_hero');
  assert.equal(studioSession.session.recipe.render.groundBackdrop.style, 'cyclorama');
  assert.deepEqual(
    studioSession.session.recipe.render.groundBackdrop.color,
    ENVIRONMENT_PRESETS.studio_softbox.config.defaultBackdropColor,
  );
  assert.ok(studioSession.session.recipe.bbox?.diagonal > 0);

  // 13e. CLI --backdrop override (cyclorama with studio_dark picks dark default color; --backdrop none removes backdrop; bogus fails)
  const darkSess = await prepareSession({
    inputPath: path.join(PKG_ROOT, 'dist', 'showcase050.glb'),
    envKey: 'studio_dark',
    backdrop: 'cyclorama',
    denoise: false,
  });
  assert.equal(darkSess.effective.backdrop, 'cyclorama');
  assert.deepEqual(
    darkSess.session.recipe.render.groundBackdrop.color,
    ENVIRONMENT_PRESETS.studio_dark.config.defaultBackdropColor,
  );

  const noBgSess = await prepareSession({
    inputPath: studioRecipePath,
    backdrop: 'none',
    denoise: false,
    offline: true,
  });
  assert.equal(noBgSess.effective.backdrop, 'none');
  assert.equal(noBgSess.session.recipe.render.groundBackdrop, undefined);

  const runCli = async (args) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd: PKG_ROOT });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (err) {
      return { code: err.code || 1, json: JSON.parse(err.stdout) };
    }
  };
  const badBackdropCli = await runCli(['init', 'dist/stage.glb', '--backdrop', 'dome', '--json']);
  assert.notEqual(badBackdropCli.code, 0);
  assert.equal(badBackdropCli.json.error.code, ERROR_CODES.INVALID_ARGS);

  const presetsCli = await runCli(['presets', '--json']);
  assert.equal(presetsCli.code, 0);
  assert.equal(presetsCli.json.data.materials.length, 28);
  assert.equal(presetsCli.json.data.environments.length, 10);
  assert.deepEqual(presetsCli.json.data.uvModes, ['auto', 'box', 'cylindrical', 'spherical', 'keep']);
  assert.deepEqual(presetsCli.json.data.backdropStyles, ['none', 'plane', 'cyclorama']);

  // End-to-end Sculta 0.5.0 model-camera recipe: validate + fetch --offline must accept inherited defaultCamera
  const studioValCli = await runCli(['validate', 'recipes/showcase050.studio.json', '--json']);
  assert.equal(studioValCli.code, 0);
  assert.equal(studioValCli.json.data.valid, true);
});

test('14. v1.2.0 Multi-view & turntable planning, batch output paths, async server IPC & CLI flags', async () => {
  const bbox = { center: [1, 0.5, -0.5], size: [2, 1, 2], min: [0, 0, -1.5], max: [2, 1, 0.5], diagonal: 3.0 };

  // 14a. Standard views sit at expected compass quadrants around bbox center
  const front = buildStandardViewCamera('front', bbox);
  const right = buildStandardViewCamera('right', bbox);
  const back = buildStandardViewCamera('back', bbox);
  const left = buildStandardViewCamera('left', bbox);
  const top = buildStandardViewCamera('top', bbox);
  assert.ok(front.position[2] > bbox.center[2], 'front must be on +Z side');
  assert.ok(right.position[0] > bbox.center[0], 'right must be on +X side');
  assert.ok(back.position[2] < bbox.center[2], 'back must be on -Z side');
  assert.ok(left.position[0] < bbox.center[0], 'left must be on -X side');
  assert.ok(top.position[1] > front.position[1], 'top must be elevated above front');
  assert.deepEqual(front.target, bbox.center);

  // 14b. Turntable ring evenly orbits 360 degrees and validates bounds
  const ring = buildTurntableCameras(8, bbox, front);
  assert.equal(ring.keys.length, 8);
  assert.deepEqual(ring.keys, ['turntable_00', 'turntable_01', 'turntable_02', 'turntable_03', 'turntable_04', 'turntable_05', 'turntable_06', 'turntable_07']);
  assert.equal(ring.cameras.turntable_00.label, '0°');
  assert.equal(ring.cameras.turntable_04.label, '180°');
  // 0° and 180° should sit on opposite sides of center in XZ
  const d0x = ring.cameras.turntable_00.position[0] - bbox.center[0];
  const d0z = ring.cameras.turntable_00.position[2] - bbox.center[2];
  const d4x = ring.cameras.turntable_04.position[0] - bbox.center[0];
  const d4z = ring.cameras.turntable_04.position[2] - bbox.center[2];
  assert.ok(Math.abs(d0x + d4x) < 0.02 && Math.abs(d0z + d4z) < 0.02, '0° and 180° turntable shots must oppose each other');
  assert.throws(() => buildTurntableCameras(1, bbox), (err) => err.code === ERROR_CODES.INVALID_ARGS);
  assert.throws(() => buildTurntableCameras(37, bbox), (err) => err.code === ERROR_CODES.INVALID_ARGS);
  assert.throws(() => buildTurntableCameras(3.5, bbox), (err) => err.code === ERROR_CODES.INVALID_ARGS);

  // 14c. resolveBatchRenderPlan aliases, recipe camera reuse, mutual exclusion, duplicates & collisions
  const sessionRecipe = {
    cameras: {
      sculta_hero: { label: 'Sculta Hero', position: [3, 2, 4], target: [1, 0.5, -0.5], fov: 36 },
      detail: { label: 'Detail', position: [2, 1, 1], target: [1, 0.5, -0.5], fov: 30 },
    },
  };
  assert.equal(resolveBatchRenderPlan({ sessionRecipe, bbox, baseCamKey: 'sculta_hero' }), null);

  const quadPlan = resolveBatchRenderPlan({ views: '4', contactSheet: true, sessionRecipe, bbox, baseCamKey: 'sculta_hero' });
  assert.equal(quadPlan.batchType, 'views');
  assert.deepEqual(quadPlan.shots.map((s) => s.key), ['front', 'right', 'back', 'left']);
  assert.equal(quadPlan.contactSheet, true);

  const hero4Plan = resolveBatchRenderPlan({ views: 'hero4', sessionRecipe, bbox, baseCamKey: 'sculta_hero' });
  assert.deepEqual(hero4Plan.shots.map((s) => s.key), ['hero', 'right', 'back', 'top']);

  const allPlan = resolveBatchRenderPlan({ views: 'all', sessionRecipe, bbox, baseCamKey: 'sculta_hero' });
  assert.deepEqual(allPlan.shots.map((s) => s.key), ['sculta_hero', 'detail']);
  assert.equal(Object.keys(allPlan.extraCameras).length, 0);

  const mixedPlan = resolveBatchRenderPlan({ views: ['sculta_hero', 'back', 'top'], sessionRecipe, bbox, baseCamKey: 'sculta_hero' });
  assert.deepEqual(mixedPlan.shots.map((s) => s.key), ['sculta_hero', 'back', 'top']);
  assert.equal(mixedPlan.extraCameras.sculta_hero, undefined, 'existing model camera must not be overwritten');
  assert.ok(mixedPlan.extraCameras.back && mixedPlan.extraCameras.top);

  assert.throws(
    () => resolveBatchRenderPlan({ views: '4', turntable: 4, sessionRecipe, bbox, baseCamKey: 'sculta_hero' }),
    (err) => err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => resolveBatchRenderPlan({ contactSheet: true, sessionRecipe, bbox, baseCamKey: 'sculta_hero' }),
    (err) => err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => resolveBatchRenderPlan({ views: 'front,bogus_angle', sessionRecipe, bbox, baseCamKey: 'sculta_hero' }),
    (err) => err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => resolveBatchRenderPlan({ views: 'front,front', sessionRecipe, bbox, baseCamKey: 'sculta_hero' }),
    (err) => err.code === ERROR_CODES.INVALID_ARGS,
  );
  assert.throws(
    () => resolveBatchRenderPlan({
      views: 'cam 1,cam_1',
      sessionRecipe: { cameras: { 'cam 1': front, cam_1: back } },
      bbox,
      baseCamKey: 'cam 1',
    }),
    (err) => err.code === ERROR_CODES.INVALID_ARGS,
  );

  // 14d. Deterministic output paths for directory vs .png targets
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-batch-'));
  try {
    const pngPaths = resolveBatchOutputPaths({
      outPath: path.join(tmpDir, 'quad_sheet.png'),
      workspaceRoot: tmpDir,
      baseName: 'part',
      batchPlan: quadPlan,
    });
    assert.equal(pngPaths.contactSheetPath, path.join(tmpDir, 'quad_sheet.png'));
    assert.equal(pngPaths.framePaths.front, path.join(tmpDir, 'quad_sheet_front.png'));
    assert.equal(pngPaths.framePaths.left, path.join(tmpDir, 'quad_sheet_left.png'));

    const dirPaths = resolveBatchOutputPaths({
      outPath: path.join(tmpDir, 'shots_dir'),
      workspaceRoot: tmpDir,
      baseName: 'part',
      batchPlan: quadPlan,
    });
    assert.equal(dirPaths.contactSheetPath, path.join(tmpDir, 'shots_dir', 'contact_sheet.png'));
    assert.equal(dirPaths.framePaths.back, path.join(tmpDir, 'shots_dir', 'back.png'));

    // 14e. Server async /__save?shot=... and /__done ordering
    const events = [];
    const srv = createStudioServer({
      workspaceRoot: tmpDir,
      onSave: async (id, buf, shot) => {
        await new Promise((r) => setTimeout(r, 20));
        events.push(`save:${id}:${shot}:${buf.length}`);
      },
      onDone: (id) => {
        events.push(`done:${id}`);
      },
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const { port } = srv.address();
      const r1 = await fetch(`http://127.0.0.1:${port}/__save?id=s1&shot=front`, { method: 'POST', body: 'PNG1' });
      assert.equal(r1.status, 200);
      const r2 = await fetch(`http://127.0.0.1:${port}/__save?id=s1&shot=__contact_sheet`, { method: 'POST', body: 'SHEET' });
      assert.equal(r2.status, 200);
      const r3 = await fetch(`http://127.0.0.1:${port}/__done?id=s1`, { method: 'POST' });
      assert.equal(r3.status, 200);
      assert.deepEqual(events, ['save:s1:front:4', 'save:s1:__contact_sheet:5', 'done:s1']);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // 14f. CLI validation & presets metadata for multi-view/turntable
  const runCli = async (args) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd: PKG_ROOT });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (err) {
      return { code: err.code || 1, json: JSON.parse(err.stdout) };
    }
  };
  const presetsRes = await runCli(['presets', '--json']);
  assert.equal(presetsRes.code, 0);
  assert.deepEqual(presetsRes.json.data.standardViews, ['front', 'right', 'back', 'left', 'hero', 'top']);
  assert.deepEqual(presetsRes.json.data.viewAliases['4'], ['front', 'right', 'back', 'left']);
  assert.deepEqual(presetsRes.json.data.turntableRange, { min: 2, max: 36 });

  const bareViewsFlag = await runCli(['render', 'dist/stage.glb', '--views', '--json']);
  assert.notEqual(bareViewsFlag.code, 0);
  assert.equal(bareViewsFlag.json.error.code, ERROR_CODES.INVALID_ARGS);

  const conflictCli = await runCli(['render', 'dist/stage.glb', '--views', '4', '--turntable', '4', '--no-denoise', '--json']);
  assert.notEqual(conflictCli.code, 0);
  assert.equal(conflictCli.json.error.code, ERROR_CODES.INVALID_ARGS);

  const orphanSheetCli = await runCli(['render', 'dist/stage.glb', '--contact-sheet', '--no-denoise', '--json']);
  assert.notEqual(orphanSheetCli.code, 0);
  assert.equal(orphanSheetCli.json.error.code, ERROR_CODES.INVALID_ARGS);
});

test('15. v1.2.0 Official-SDK MCP server: tool schemas, protocol errors, workflow parity & real stdio child process', async () => {
  // 15a. In-memory official SDK transport tests (all 6 tools + protocol error checks)
  const server = createLookdevMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-mcp-'));
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'lookdev_fetch',
      'lookdev_init',
      'lookdev_inspect',
      'lookdev_presets',
      'lookdev_render',
      'lookdev_validate',
    ]);
    const renderTool = listed.tools.find((t) => t.name === 'lookdev_render');
    assert.ok(renderTool.inputSchema.properties.views);
    assert.ok(renderTool.inputSchema.properties.turntable);
    assert.ok(renderTool.inputSchema.properties.contactSheet);
    assert.ok(renderTool.inputSchema.properties.includeImage);
    assert.ok(renderTool.inputSchema.properties.materials);

    // Presets tool
    const presetsCall = await client.callTool({ name: 'lookdev_presets', arguments: {} });
    assert.ok(!presetsCall.isError);
    const presetsPayload = JSON.parse(presetsCall.content[0].text);
    assert.equal(presetsPayload.ok, true);
    assert.equal(presetsPayload.data.materials.length, 28);
    assert.equal(presetsPayload.data.environments.length, 10);

    // Inspect tool on bundled Sculta 0.5.0 showcase
    const inspectCall = await client.callTool({
      name: 'lookdev_inspect',
      arguments: { modelPath: path.join(PKG_ROOT, 'dist', 'showcase050.glb') },
    });
    assert.ok(!inspectCall.isError);
    const inspectPayload = JSON.parse(inspectCall.content[0].text);
    assert.equal(inspectPayload.ok, true);
    assert.equal(inspectPayload.data.sculta.isSculta, true);
    assert.ok(inspectPayload.warnings.some((w) => w.code === WARNING_CODES.UNASSIGNED_PART));

    // Init + Validate + Fetch (offline procedural) round-trip
    const draftPath = path.join(tmpDir, 'mcp_draft.json');
    const initCall = await client.callTool({
      name: 'lookdev_init',
      arguments: {
        modelPath: path.join(PKG_ROOT, 'dist', 'showcase050.glb'),
        outPath: draftPath,
        root: PKG_ROOT,
        env: 'studio_softbox',
        backdrop: 'cyclorama',
        materials: { pedestal: 'marble', gear_body: 'anodized_aluminum' },
        source: 'procedural',
      },
    });
    assert.ok(!initCall.isError);
    const initPayload = JSON.parse(initCall.content[0].text);
    assert.equal(initPayload.ok, true);
    assert.equal(initPayload.data.backdrop, 'cyclorama');
    assert.deepEqual(initPayload.data.boundMaterials, ['pedestal', 'gear_body']);

    const valCall = await client.callTool({
      name: 'lookdev_validate',
      arguments: { recipePath: draftPath, root: PKG_ROOT },
    });
    assert.ok(!valCall.isError);
    assert.equal(JSON.parse(valCall.content[0].text).data.valid, true);

    // Validation failure returns structured isError: true envelope
    const badRecipe = path.join(tmpDir, 'bad.json');
    await fsp.writeFile(badRecipe, JSON.stringify({ model: '/dist/showcase050.glb', environment: 'no_such_env' }), 'utf8');
    const badValCall = await client.callTool({
      name: 'lookdev_validate',
      arguments: { recipePath: badRecipe, root: PKG_ROOT },
    });
    assert.equal(badValCall.isError, true);
    const badValPayload = JSON.parse(badValCall.content[0].text);
    assert.equal(badValPayload.ok, false);
    assert.equal(badValPayload.error.code, ERROR_CODES.UNKNOWN_PRESET);

    // Render mutual exclusion returns structured business error
    const conflictRender = await client.callTool({
      name: 'lookdev_render',
      arguments: {
        inputPath: path.join(PKG_ROOT, 'dist', 'stage.glb'),
        views: '4',
        turntable: 4,
        denoise: false,
      },
    });
    assert.equal(conflictRender.isError, true);
    assert.equal(JSON.parse(conflictRender.content[0].text).error.code, ERROR_CODES.INVALID_ARGS);

    // Fetch missing file returns structured business error
    const missingFetch = await client.callTool({
      name: 'lookdev_fetch',
      arguments: { recipePath: path.join(tmpDir, 'nope.json'), offline: true },
    });
    assert.equal(missingFetch.isError, true);
    assert.equal(JSON.parse(missingFetch.content[0].text).error.code, ERROR_CODES.FILE_NOT_FOUND);

    // Official SDK + Zod input validation intercepts blank strings, out-of-range turntable & unknown tools before business handlers run
    const blankRes = await client.callTool({ name: 'lookdev_inspect', arguments: { modelPath: '   ' } });
    assert.equal(blankRes.isError, true);
    assert.match(blankRes.content[0].text, /Input validation error|Invalid arguments/i);
    assert.doesNotMatch(blankRes.content[0].text, /ERR_FILE_NOT_FOUND|ENOENT/);

    const rangeRes = await client.callTool({ name: 'lookdev_render', arguments: { inputPath: 'dist/stage.glb', turntable: 99 } });
    assert.equal(rangeRes.isError, true);
    assert.match(rangeRes.content[0].text, /Input validation error|Invalid arguments/i);

    const unknownToolRes = await client.callTool({ name: 'lookdev_nonexistent', arguments: {} });
    assert.equal(unknownToolRes.isError, true);
    assert.match(unknownToolRes.content[0].text, /not found|unknown/i);
  } finally {
    await Promise.all([client.close(), server.close()]);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // 15b. Real child-process stdio transport launching bin/mcp.mjs
  const stdioClient = new Client({ name: 'stdio-smoke-client', version: '1.0.0' });
  const stdioTransport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_PATH],
    cwd: PKG_ROOT,
  });
  await stdioClient.connect(stdioTransport);
  try {
    const tools = await stdioClient.listTools();
    assert.equal(tools.tools.length, 6);
    const res = await stdioClient.callTool({
      name: 'lookdev_inspect',
      arguments: { modelPath: path.join(PKG_ROOT, 'dist', 'stage.glb') },
    });
    assert.ok(!res.isError);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.data.totalTriangles > 0);
  } finally {
    await stdioClient.close();
  }
});

test('16. v1.2.1 Hardening: prototype-key immunity, pre-fetch batch validation, remote URL rejection, port bounds, SCULTA_CACHE_DIR & 0.4.x fixture', async () => {
  const protoKeys = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'];
  const sampleInspection = await inspectScultaGlbFile(path.join(PKG_ROOT, 'dist', 'stage.glb'));
  const bbox = sampleInspection.bbox;

  // 16a. P1: Null-prototype registries & own-property lookups reject Object.prototype keys everywhere
  assert.equal(Object.getPrototypeOf(MATERIAL_PRESETS), null);
  assert.equal(Object.getPrototypeOf(ENVIRONMENT_PRESETS), null);
  assert.equal(Object.getPrototypeOf(QUALITY_PRESETS), null);

  for (const key of protoKeys) {
    assert.throws(() => parseInlineMaterials(`gear=${key}`), (err) => err.code === ERROR_CODES.UNKNOWN_PRESET);
    assert.throws(() => resolveMaterialPreset(key), (err) => err.code === ERROR_CODES.UNKNOWN_PRESET);
    assert.throws(() => resolveEnvironmentPreset(key), (err) => err.code === ERROR_CODES.UNKNOWN_PRESET);

    const vMat = validateRecipe({ model: 'dist/stage.glb', materials: { gear: { preset: key } } });
    assert.equal(vMat.valid, false, `Expected validateRecipe to reject material preset "${key}"`);
    const vEnv = validateRecipe({ model: 'dist/stage.glb', environment: key });
    assert.equal(vEnv.valid, false, `Expected validateRecipe to reject environment "${key}"`);
    const vCam = validateRecipe({ model: 'dist/stage.glb', cameras: { hero: { position: [1, 1, 1], target: [0, 0, 0] } }, defaultCamera: key });
    assert.equal(vCam.valid, false, `Expected validateRecipe to reject defaultCamera "${key}"`);

    assert.throws(
      () => buildSessionRecipe({ inspection: sampleInspection, modelUrl: '/dist/stage.glb', quality: key }),
      (err) => err.code === ERROR_CODES.INVALID_ARGS,
    );
    assert.throws(
      () => buildSessionRecipe({ inspection: sampleInspection, modelUrl: '/dist/stage.glb', envKey: key }),
      (err) => err.code === ERROR_CODES.INVALID_ARGS,
    );
    assert.throws(
      () => buildSessionRecipe({ inspection: sampleInspection, modelUrl: '/dist/stage.glb', camKey: key }),
      (err) => err.code === ERROR_CODES.INVALID_ARGS,
    );
    assert.throws(
      () => resolveBatchRenderPlan({ views: key, sessionRecipe: { cameras: {} }, bbox, baseCamKey: 'hero' }),
      (err) => err.code === ERROR_CODES.INVALID_ARGS,
    );
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sculta-lookdev-v121-'));
  const runCli = async (args, envExtra = {}) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
        cwd: PKG_ROOT,
        env: { ...process.env, ...envExtra },
      });
      return { code: 0, stdout, json: stdout.trim().startsWith('{') ? JSON.parse(stdout) : null };
    } catch (err) {
      const out = err.stdout || '';
      return { code: err.code || 1, stdout: out, json: out.trim().startsWith('{') ? JSON.parse(out) : null };
    }
  };

  try {
    // CLI end-to-end prototype key checks (must fail immediately with zero file written and zero browser hang)
    const protoInitOut = path.join(tmpDir, 'should_not_exist.json');
    const badInitMat = await runCli(['init', 'dist/stage.glb', '--mat', 'gear=toString', '--out', protoInitOut, '--json']);
    assert.notEqual(badInitMat.code, 0);
    assert.equal(badInitMat.json.error.code, ERROR_CODES.UNKNOWN_PRESET);
    assert.equal(fs.existsSync(protoInitOut), false);

    const badInitEnv = await runCli(['init', 'dist/stage.glb', '--env', 'valueOf', '--out', protoInitOut, '--json']);
    assert.notEqual(badInitEnv.code, 0);
    assert.equal(badInitEnv.json.error.code, ERROR_CODES.UNKNOWN_PRESET);
    assert.equal(fs.existsSync(protoInitOut), false);

    for (const badArgs of [
      ['render', 'dist/stage.glb', '--env', 'toString', '--no-denoise', '--offline', '--json'],
      ['render', 'dist/stage.glb', '--camera', 'toString', '--no-denoise', '--offline', '--json'],
      ['render', 'dist/stage.glb', '--views', 'constructor', '--no-denoise', '--offline', '--json'],
      ['render', 'dist/stage.glb', '--quality', 'toString', '--no-denoise', '--offline', '--json'],
    ]) {
      const r = await runCli(badArgs);
      assert.notEqual(r.code, 0, `Expected failure for ${badArgs.join(' ')}`);
      assert.equal(r.json.error.code, ERROR_CODES.INVALID_ARGS, `Wrong error code for ${badArgs.join(' ')}: ${JSON.stringify(r.json)}`);
    }

    // 16b. P2: Batch render flags validate BEFORE asset fetch / cache check (empty SCULTA_CACHE_DIR + --offline)
    const emptyCacheDir = path.join(tmpDir, 'empty-cache');
    const badViewsOffline = await runCli(
      ['render', 'recipes/nobita.lookdev.json', '--views', 'bogus', '--offline', '--json'],
      { SCULTA_CACHE_DIR: emptyCacheDir },
    );
    assert.notEqual(badViewsOffline.code, 0);
    assert.equal(badViewsOffline.json.error.code, ERROR_CODES.INVALID_ARGS);
    assert.equal(fs.existsSync(emptyCacheDir), false, 'Invalid --views must fail before touching cache directory');

    const badSheetOffline = await runCli(
      ['render', 'recipes/nobita.lookdev.json', '--contact-sheet', '--offline', '--json'],
      { SCULTA_CACHE_DIR: emptyCacheDir },
    );
    assert.notEqual(badSheetOffline.code, 0);
    assert.equal(badSheetOffline.json.error.code, ERROR_CODES.INVALID_ARGS);

    // 16c. P3: Remote HTTP(S) model URLs are rejected consistently by validate AND render
    const httpRecipe = path.join(tmpDir, 'remote_model.json');
    await fsp.writeFile(httpRecipe, JSON.stringify({ model: 'https://example.com/model.glb' }), 'utf8');
    const httpVal = await runCli(['validate', httpRecipe, '--offline', '--json']);
    assert.notEqual(httpVal.code, 0);
    assert.equal(httpVal.json.error.code, ERROR_CODES.INVALID_RECIPE);

    const httpRender = await runCli(['render', httpRecipe, '--no-denoise', '--offline', '--json']);
    assert.notEqual(httpRender.code, 0);
    assert.equal(httpRender.json.error.code, ERROR_CODES.INVALID_RECIPE);

    // 16d. P4: Missing model file does NOT cascade a spurious defaultCamera error; invalid --port returns ERR_INVALID_ARGS
    const missingModelRecipe = path.join(tmpDir, 'missing_model.json');
    await fsp.writeFile(
      missingModelRecipe,
      JSON.stringify({ model: 'dist/does_not_exist.glb', defaultCamera: 'sculta_hero' }),
      'utf8',
    );
    const missingVal = await runCli(['validate', missingModelRecipe, '--root', PKG_ROOT, '--json']);
    assert.notEqual(missingVal.code, 0);
    assert.equal(missingVal.json.data.errors.length, 1, `Expected only FILE_NOT_FOUND, got: ${JSON.stringify(missingVal.json.data.errors)}`);
    assert.equal(missingVal.json.data.errors[0].code, ERROR_CODES.FILE_NOT_FOUND);

    const badPort = await runCli(['serve', 'dist/stage.glb', '--port', '99999', '--no-denoise', '--offline', '--json']);
    assert.notEqual(badPort.code, 0);
    assert.equal(badPort.json.error.code, ERROR_CODES.INVALID_ARGS);

    // 16e. P6: SCULTA_CACHE_DIR override + HTTP serving confinement, clean relative `init` model path, 0.4.x fixture, single-source version
    const customCache = path.join(tmpDir, 'custom-cache');
    await fsp.mkdir(path.join(customCache, 'oidn'), { recursive: true });
    await fsp.writeFile(path.join(customCache, 'oidn', 'probe.txt'), 'custom-cache-ok', 'utf8');
    const prevCacheEnv = process.env.SCULTA_CACHE_DIR;
    process.env.SCULTA_CACHE_DIR = customCache;
    try {
      assert.equal(getCacheRoot(PKG_ROOT), path.resolve(customCache));
      assert.equal(getOidnWeightPath(PKG_ROOT), path.join(path.resolve(customCache), 'oidn', OIDN_WEIGHT_FILE));

      const srv = createStudioServer({ workspaceRoot: PKG_ROOT });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      try {
        const { port } = srv.address();
        const okRes = await fetch(`http://127.0.0.1:${port}/sculta-lookdev/cache/oidn/probe.txt`);
        assert.equal(okRes.status, 200);
        assert.equal(await okRes.text(), 'custom-cache-ok');
        const rawEscStatus = await new Promise((resolve, reject) => {
          const sock = net.connect(port, '127.0.0.1', () => {
            sock.write('GET /sculta-lookdev/cache/%2e%2e/remote_model.json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
          });
          let data = '';
          sock.on('data', (d) => { data += d.toString('utf8'); });
          sock.on('end', () => resolve(data.split('\r\n')[0]));
          sock.on('error', reject);
        });
        assert.match(rawEscStatus, /403/);
      } finally {
        srv.closeAllConnections?.();
        await new Promise((r) => srv.close(() => r()));
      }
    } finally {
      if (prevCacheEnv === undefined) delete process.env.SCULTA_CACHE_DIR;
      else process.env.SCULTA_CACHE_DIR = prevCacheEnv;
    }

    const cleanInitPath = path.join(tmpDir, 'clean_init.json');
    const cleanInit = await runCli(['init', 'dist/stage.glb', '--out', cleanInitPath, '--json']);
    assert.equal(cleanInit.code, 0);
    const writtenRecipe = JSON.parse(await fsp.readFile(cleanInitPath, 'utf8'));
    assert.equal(writtenRecipe.model, 'dist/stage.glb', 'init should emit clean relative path without leading slash');

    // Legacy Sculta 0.4.x style GLB fixture (no extras.sculta_yup, no cameras/lights)
    const v04Pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const v04Bin = Buffer.from(v04Pos.buffer);
    const v04Glb = packGlb({
      asset: { version: '2.0', generator: 'sculta-core 0.4.6' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'legacy_part', mesh: 0 }],
      materials: [{ name: 'body', pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0.2, roughnessFactor: 0.6 } }],
      meshes: [{ name: 'LegacyMesh', primitives: [{ attributes: { POSITION: 0 }, material: 0, mode: 4 }] }],
      buffers: [{ byteLength: v04Bin.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: v04Bin.length }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    }, v04Bin);
    const v04Info = inspectScultaGlbBuffer(v04Glb, 'legacy04.glb');
    assert.equal(v04Info.sculta.isSculta, true);
    assert.equal(v04Info.sculta.generator, 'sculta-core 0.4.6');
    assert.equal(v04Info.sculta.yUp, true);
    assert.equal(v04Info.hasAnyUV, false);
    assert.equal(v04Info.cameras.length, 0);
    assert.equal(v04Info.lights.length, 0);
    assert.equal(v04Info.materials[0].name, 'body');
    const v04Session = buildSessionRecipe({ inspection: v04Info, modelUrl: '/legacy04.glb' });
    assert.equal(v04Session.effective.camera, 'hero');
    assert.equal(v04Session.sessionRecipe.uvMode, 'auto');

    // Single-source version checks
    const pkgMeta = JSON.parse(await fsp.readFile(path.join(PKG_ROOT, 'package.json'), 'utf8'));
    assert.equal(PKG_VERSION, pkgMeta.version);
    assert.ok(USER_AGENT.startsWith(`sculta-lookdev/${pkgMeta.version} `));
    const helpRes = await runCli(['--help']);
    assert.equal(helpRes.code, 0);
    assert.ok(helpRes.stdout.includes(`sculta-lookdev v${pkgMeta.version}`));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
