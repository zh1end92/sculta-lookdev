import fsp from 'node:fs/promises';
import path from 'node:path';
import { ERROR_CODES, WARNING_CODES, LookdevError, makeWarning } from './errors.mjs';

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"
const UNSUPPORTED_REQUIRED_EXTS = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression'];

function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function mat4FromTRS(t = [0, 0, 0], r = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function normalizeVec3(v, fallback = [0, 0, -1]) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-8) return [...fallback];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function roundN(v, digits = 4) {
  return Number(v.toFixed(digits));
}

function readAccessorFloats(gltf, bin, accessorIndex, expectedComponents) {
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc) return null;
  if (acc.sparse) {
    throw new LookdevError(
      ERROR_CODES.UNSUPPORTED_GLB,
      `Sparse glTF accessor (index ${accessorIndex}) is not supported.`,
      { hint: 'Export a standard uncompressed .glb directly from Sculta.' },
    );
  }
  if (acc.bufferView == null || acc.componentType !== 5126) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const stride = bv.byteStride || expectedComponents * 4;
  const out = new Float32Array(acc.count * expectedComponents);
  for (let i = 0; i < acc.count; i++) {
    const off = baseOffset + i * stride;
    for (let k = 0; k < expectedComponents; k++) {
      out[i * expectedComponents + k] = bin.readFloatLE(off + k * 4);
    }
  }
  return out;
}

function readIndices(gltf, bin, accessorIndex) {
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc) return null;
  if (acc.sparse) {
    throw new LookdevError(
      ERROR_CODES.UNSUPPORTED_GLB,
      `Sparse glTF index accessor (index ${accessorIndex}) is not supported.`,
      { hint: 'Export a standard uncompressed .glb directly from Sculta.' },
    );
  }
  if (acc.bufferView == null) return null;
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Uint32Array(acc.count);
  if (acc.componentType === 5125) {
    const stride = bv.byteStride || 4;
    for (let i = 0; i < acc.count; i++) out[i] = bin.readUInt32LE(baseOffset + i * stride);
  } else if (acc.componentType === 5123) {
    const stride = bv.byteStride || 2;
    for (let i = 0; i < acc.count; i++) out[i] = bin.readUInt16LE(baseOffset + i * stride);
  } else if (acc.componentType === 5121) {
    const stride = bv.byteStride || 1;
    for (let i = 0; i < acc.count; i++) out[i] = bin.readUInt8(baseOffset + i * stride);
  } else {
    return null;
  }
  return out;
}

function readInstanceMatrices(gltf, bin, node, parentWorld) {
  const ext = node.extensions?.EXT_mesh_gpu_instancing;
  const attrs = ext?.attributes;
  if (!attrs) return [parentWorld];

  const trans = attrs.TRANSLATION != null ? readAccessorFloats(gltf, bin, attrs.TRANSLATION, 3) : null;
  const rot = attrs.ROTATION != null ? readAccessorFloats(gltf, bin, attrs.ROTATION, 4) : null;
  const scl = attrs.SCALE != null ? readAccessorFloats(gltf, bin, attrs.SCALE, 3) : null;

  const count = trans ? trans.length / 3 : rot ? rot.length / 4 : scl ? scl.length / 3 : 0;
  if (count <= 0) return [parentWorld];

  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const t = trans ? [trans[i * 3], trans[i * 3 + 1], trans[i * 3 + 2]] : [0, 0, 0];
    const r = rot ? [rot[i * 4], rot[i * 4 + 1], rot[i * 4 + 2], rot[i * 4 + 3]] : [0, 0, 0, 1];
    const s = scl ? [scl[i * 3], scl[i * 3 + 1], scl[i * 3 + 2]] : [1, 1, 1];
    out[i] = mat4Multiply(parentWorld, mat4FromTRS(t, r, s));
  }
  return out;
}

function uniqueName(rawName, usedSet, fallbackBase) {
  const base = (typeof rawName === 'string' && rawName.trim()) ? rawName.trim() : fallbackBase;
  if (!usedSet.has(base)) {
    usedSet.add(base);
    return base;
  }
  let idx = 2;
  while (usedSet.has(`${base}_${idx}`)) idx++;
  const name = `${base}_${idx}`;
  usedSet.add(name);
  return name;
}

/**
 * Parses a Sculta (0.4.x / 0.5.0) uncompressed binary glTF 2.0 (`.glb`) buffer.
 *
 * Enforces the strict v1.0 Sculta contract:
 * - Uncompressed glTF 2.0 binary with TRIANGLES (mode 4) primitives only.
 * - Assigned glTF materials MUST have an explicit non-empty `name` (no `@mat:` hacks).
 * - Unassigned primitives (bare Sculta parts without `mat(...)`) are reported in `unassignedParts`.
 * - Extracts full Sculta 0.5.0 scene metadata: named materials, embedded textures, `TEXCOORD_0`,
 *   `COLOR_0` vertex colors, glTF `cameras[]`, `KHR_lights_punctual`, and `EXT_mesh_gpu_instancing`.
 */
export function inspectScultaGlbBuffer(buf, fileLabel = '<buffer>') {
  if (!Buffer.isBuffer(buf) || buf.length < 20) {
    throw new LookdevError(ERROR_CODES.UNSUPPORTED_GLB, `Invalid GLB file (too small): ${fileLabel}`, {
      hint: 'Export a binary glTF 2.0 (.glb) file from Sculta.',
    });
  }
  if (buf.readUInt32LE(0) !== GLB_MAGIC) {
    throw new LookdevError(ERROR_CODES.UNSUPPORTED_GLB, `Not a valid binary GLB header: ${fileLabel}`, {
      hint: 'Ensure the file is a binary .glb (not JSON .gltf, .stl, or .obj).',
    });
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2) {
    throw new LookdevError(ERROR_CODES.UNSUPPORTED_GLB, `Unsupported glTF version ${version} (expected 2): ${fileLabel}`, {
      hint: 'Export a glTF 2.0 .glb file from Sculta.',
    });
  }

  let offset = 12;
  let gltf = null;
  let bin = Buffer.alloc(0);

  while (offset + 8 <= buf.length) {
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + chunkLen);
    if (chunkType === CHUNK_JSON) {
      try {
        gltf = JSON.parse(buf.subarray(dataStart, dataEnd).toString('utf8'));
      } catch (err) {
        throw new LookdevError(ERROR_CODES.UNSUPPORTED_GLB, `Malformed GLB JSON chunk in ${fileLabel}: ${err.message}`);
      }
    } else if (chunkType === CHUNK_BIN) {
      bin = buf.subarray(dataStart, dataEnd);
    }
    offset = dataStart + chunkLen;
  }

  if (!gltf) {
    throw new LookdevError(ERROR_CODES.UNSUPPORTED_GLB, `Missing JSON chunk in GLB: ${fileLabel}`);
  }

  const requiredExts = gltf.extensionsRequired || [];
  const blocked = requiredExts.filter((ext) => UNSUPPORTED_REQUIRED_EXTS.includes(ext));
  if (blocked.length > 0) {
    throw new LookdevError(
      ERROR_CODES.UNSUPPORTED_GLB,
      `Unsupported compressed GLB (${blocked.join(', ')}): ${fileLabel}.`,
      { hint: 'Export a standard uncompressed .glb directly from Sculta.' },
    );
  }

  const nodes = gltf.nodes || [];
  const meshes = gltf.meshes || [];
  const rawMats = gltf.materials || [];
  const rawCameras = gltf.cameras || [];
  const rawLights = gltf.extensions?.KHR_lights_punctual?.lights || [];

  const sceneIdx = gltf.scene ?? 0;
  let rootIndices = gltf.scenes?.[sceneIdx]?.nodes;
  if (!rootIndices) {
    const childSet = new Set();
    for (const n of nodes) for (const c of n.children || []) childSet.add(c);
    rootIndices = nodes.map((_, i) => i).filter((i) => !childSet.has(i));
  }

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const matMap = new Map();
  const unassignedMap = new Map();
  const rawCameraNodes = [];
  const rawLightNodes = [];
  const warnings = [];

  const generator = gltf.asset?.generator || 'unknown';
  const scultaYup = gltf.asset?.extras?.sculta_yup;
  const yUp = scultaYup !== false;
  if (scultaYup === false) {
    warnings.push(
      makeWarning(
        WARNING_CODES.ZUP_MODEL,
        `GLB "${fileLabel}" was exported with Z-up coordinates (sculta_yup=false).`,
        'Re-export from Sculta with default Y-up glTF coordinates so cameras and skies align vertically.',
      ),
    );
  }

  let totalTriangles = 0;
  let totalVertices = 0;
  let totalInstances = 0;
  let hasAnyUV = false;
  let allHaveUV = true;
  let hasAnyVertexColors = false;
  let hasAnyEmbeddedTexture = false;
  let primitiveCount = 0;

  function ensureNamedMaterial(matIndex) {
    const raw = rawMats[matIndex];
    const cleanName = typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (!cleanName) {
      throw new LookdevError(
        ERROR_CODES.UNNAMED_MATERIAL,
        `GLB "${fileLabel}" contains an unnamed material at glTF materials[${matIndex}].`,
        {
          hint: 'Assign an explicit name via `| mat("material_name", ...)` in your Sculta script and re-export.',
        },
      );
    }
    let entry = matMap.get(cleanName);
    if (!entry) {
      const pbr = raw.pbrMetallicRoughness || {};
      const bcf = pbr.baseColorFactor || [1.0, 1.0, 1.0, 1.0];
      const ef = raw.emissiveFactor || [0, 0, 0];
      const emStrength = raw.extensions?.KHR_materials_emissive_strength?.emissiveStrength;
      const transmission = raw.extensions?.KHR_materials_transmission?.transmissionFactor;
      const ior = raw.extensions?.KHR_materials_ior?.ior;
      const hasBaseTex = Boolean(pbr.baseColorTexture);
      const hasEmTex = Boolean(raw.emissiveTexture);
      if (hasBaseTex || hasEmTex) hasAnyEmbeddedTexture = true;

      entry = {
        name: cleanName,
        triangles: 0,
        area: 0,
        hasUV: false,
        allHaveUV: true,
        hasVertexColors: false,
        hasBaseColorTexture: hasBaseTex,
        hasEmissiveTexture: hasEmTex,
        baseColor: [
          roundN(linearToSrgb(bcf[0]), 3),
          roundN(linearToSrgb(bcf[1]), 3),
          roundN(linearToSrgb(bcf[2]), 3),
        ],
        alpha: roundN(bcf[3] ?? 1.0, 3),
        alphaMode: raw.alphaMode || 'OPAQUE',
        doubleSided: Boolean(raw.doubleSided),
        metallic: roundN(pbr.metallicFactor ?? 1.0, 3),
        roughness: roundN(pbr.roughnessFactor ?? 1.0, 3),
        emissive: ef.some((v) => v > 0.001) ? ef.map((v) => roundN(v, 3)) : null,
        emissiveStrength: emStrength != null ? roundN(emStrength, 3) : null,
        transmission: transmission != null ? roundN(transmission, 3) : null,
        ior: ior != null ? roundN(ior, 3) : null,
      };
      matMap.set(cleanName, entry);
    }
    return entry;
  }

  function ensureUnassignedPart(partName) {
    let entry = unassignedMap.get(partName);
    if (!entry) {
      entry = {
        partName,
        triangles: 0,
        area: 0,
        hasUV: false,
        hasVertexColors: false,
      };
      unassignedMap.set(partName, entry);
    }
    return entry;
  }

  function visitNode(nodeIdx, parentWorld) {
    const node = nodes[nodeIdx];
    if (!node) return;
    const local = node.matrix ? node.matrix : mat4FromTRS(node.translation, node.rotation, node.scale);
    const world = mat4Multiply(parentWorld, local);

    if (node.camera != null && rawCameras[node.camera]) {
      const camDef = rawCameras[node.camera];
      if (camDef.type === 'perspective' && camDef.perspective) {
        const position = [world[12], world[13], world[14]];
        const forward = normalizeVec3([-world[8], -world[9], -world[10]], [0, 0, -1]);
        const up = normalizeVec3([world[4], world[5], world[6]], [0, 1, 0]);
        const fovDeg = ((camDef.perspective.yfov ?? (38 * Math.PI) / 180) * 180) / Math.PI;
        rawCameraNodes.push({
          rawName: node.name || camDef.name || '',
          position,
          forward,
          up,
          fov: roundN(fovDeg, 2),
          znear: roundN(camDef.perspective.znear ?? 0.05, 4),
          zfar: camDef.perspective.zfar != null ? roundN(camDef.perspective.zfar, 3) : null,
        });
      }
    }

    const khrLightIdx = node.extensions?.KHR_lights_punctual?.light;
    if (khrLightIdx != null && rawLights[khrLightIdx]) {
      const lt = rawLights[khrLightIdx];
      const position = [world[12], world[13], world[14]];
      const direction = normalizeVec3([-world[8], -world[9], -world[10]], [0, -1, 0]);
      rawLightNodes.push({
        rawName: node.name || lt.name || '',
        type: lt.type || 'point',
        color: Array.isArray(lt.color) ? lt.color.map((c) => roundN(c, 3)) : [1, 1, 1],
        intensity: roundN(lt.intensity ?? 1.0, 3),
        range: lt.range != null ? roundN(lt.range, 3) : 0,
        position: position.map((v) => roundN(v, 4)),
        direction: direction.map((v) => roundN(v, 4)),
        innerConeDeg: lt.spot?.innerConeAngle != null ? roundN((lt.spot.innerConeAngle * 180) / Math.PI, 2) : null,
        outerConeDeg: lt.spot?.outerConeAngle != null ? roundN((lt.spot.outerConeAngle * 180) / Math.PI, 2) : null,
      });
    }

    if (node.mesh != null && meshes[node.mesh]) {
      const mesh = meshes[node.mesh];
      const partName = (node.name || mesh.name || `part_${node.mesh}`).trim();
      const instanceMats = readInstanceMatrices(gltf, bin, node, world);
      totalInstances += instanceMats.length;

      for (const prim of mesh.primitives || []) {
        if (prim.extensions?.KHR_draco_mesh_compression || prim.extensions?.EXT_meshopt_compression) {
          throw new LookdevError(
            ERROR_CODES.UNSUPPORTED_GLB,
            `Unsupported compressed mesh primitive in ${fileLabel}.`,
            { hint: 'Export a standard uncompressed .glb directly from Sculta.' },
          );
        }
        const mode = prim.mode ?? 4;
        if (mode !== 4) {
          throw new LookdevError(
            ERROR_CODES.UNSUPPORTED_GLB,
            `Unsupported glTF primitive mode ${mode} in ${fileLabel} (only TRIANGLES mode 4 is supported).`,
            { hint: 'Export a standard triangle mesh .glb directly from Sculta.' },
          );
        }

        primitiveCount++;
        const pos = readAccessorFloats(gltf, bin, prim.attributes?.POSITION, 3);
        const uvPresent = prim.attributes?.TEXCOORD_0 != null;
        const vcolorPresent = prim.attributes?.COLOR_0 != null;
        if (uvPresent) hasAnyUV = true;
        else allHaveUV = false;
        if (vcolorPresent) hasAnyVertexColors = true;

        const targetEntry =
          prim.material != null ? ensureNamedMaterial(prim.material) : ensureUnassignedPart(partName);

        if (uvPresent) targetEntry.hasUV = true;
        else if ('allHaveUV' in targetEntry) targetEntry.allHaveUV = false;
        if (vcolorPresent) targetEntry.hasVertexColors = true;

        if (!pos) continue;
        const vertCount = pos.length / 3;
        const indices = prim.indices != null ? readIndices(gltf, bin, prim.indices) : null;
        const idxCount = indices ? indices.length : vertCount;
        const triCount = Math.floor(idxCount / 3);

        for (const instWorld of instanceMats) {
          totalVertices += vertCount;
          const worldPos = new Float32Array(pos.length);
          for (let i = 0; i < vertCount; i++) {
            const [wx, wy, wz] = transformPoint(instWorld, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
            worldPos[i * 3] = wx;
            worldPos[i * 3 + 1] = wy;
            worldPos[i * 3 + 2] = wz;
            if (wx < min[0]) min[0] = wx;
            if (wy < min[1]) min[1] = wy;
            if (wz < min[2]) min[2] = wz;
            if (wx > max[0]) max[0] = wx;
            if (wy > max[1]) max[1] = wy;
            if (wz > max[2]) max[2] = wz;
          }

          let area = 0;
          for (let t = 0; t < triCount; t++) {
            const i0 = indices ? indices[t * 3] : t * 3;
            const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
            const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;
            if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;
            const ax = worldPos[i0 * 3], ay = worldPos[i0 * 3 + 1], az = worldPos[i0 * 3 + 2];
            const e1x = worldPos[i1 * 3] - ax, e1y = worldPos[i1 * 3 + 1] - ay, e1z = worldPos[i1 * 3 + 2] - az;
            const e2x = worldPos[i2 * 3] - ax, e2y = worldPos[i2 * 3 + 1] - ay, e2z = worldPos[i2 * 3 + 2] - az;
            const cx = e1y * e2z - e1z * e2y;
            const cy = e1z * e2x - e1x * e2z;
            const cz = e1x * e2y - e1y * e2x;
            area += 0.5 * Math.hypot(cx, cy, cz);
          }
          totalTriangles += triCount;
          targetEntry.triangles += triCount;
          targetEntry.area += area;
        }
      }
    }

    for (const c of node.children || []) visitNode(c, world);
  }

  for (const r of rootIndices) visitNode(r, mat4Identity());

  if (!Number.isFinite(min[0])) {
    min[0] = min[1] = min[2] = 0;
    max[0] = max[1] = max[2] = 1;
  }

  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const diagonal = Math.max(0.01, Math.hypot(size[0], size[1], size[2]));

  const totalArea =
    [...matMap.values()].reduce((s, m) => s + m.area, 0) +
    [...unassignedMap.values()].reduce((s, p) => s + p.area, 0) || 1;

  const materials = [...matMap.values()]
    .map((m) => ({
      ...m,
      area: roundN(m.area, 3),
      areaPct: roundN((m.area / totalArea) * 100, 1),
    }))
    .sort((a, b) => b.area - a.area);

  const unassignedParts = [...unassignedMap.values()]
    .map((p) => ({
      ...p,
      area: roundN(p.area, 3),
      areaPct: roundN((p.area / totalArea) * 100, 1),
    }))
    .sort((a, b) => b.area - a.area);

  const usedCamNames = new Set();
  const cameras = rawCameraNodes.map((c, idx) => {
    const name = uniqueName(c.rawName, usedCamNames, idx === 0 ? 'model_camera' : `model_camera_${idx + 1}`);
    const toCenter = [center[0] - c.position[0], center[1] - c.position[1], center[2] - c.position[2]];
    const projDist = toCenter[0] * c.forward[0] + toCenter[1] * c.forward[1] + toCenter[2] * c.forward[2];
    const focusDist = projDist > 0.1 ? projDist : Math.max(1.5, diagonal * 1.2);
    const target = [
      c.position[0] + c.forward[0] * focusDist,
      c.position[1] + c.forward[1] * focusDist,
      c.position[2] + c.forward[2] * focusDist,
    ];
    // Preserve world Y-up for unrolled cameras so OrbitControls orbits cleanly around vertical Y;
    // keep exact glTF local +Y only when the camera is explicitly rolled or pointing straight up/down.
    const rx = -c.forward[2];
    const rz = c.forward[0];
    const rLen = Math.hypot(rx, rz);
    const hasRoll = rLen < 1e-3 || Math.abs((rx * c.up[0] + rz * c.up[2]) / rLen) > 1e-3 || c.up[1] < 0;
    const effectiveUp = hasRoll ? c.up.map((v) => roundN(v, 4)) : [0, 1, 0];
    return {
      name,
      label: name,
      source: 'model',
      position: c.position.map((v) => roundN(v, 4)),
      target: target.map((v) => roundN(v, 4)),
      up: effectiveUp,
      fov: c.fov,
      znear: c.znear,
      zfar: c.zfar,
      fStop: 8.0,
      focusDistance: roundN(focusDist, 3),
    };
  });

  const usedLightNames = new Set();
  const lights = rawLightNodes.map((l, idx) => ({
    name: uniqueName(l.rawName, usedLightNames, `${l.type}_light_${idx + 1}`),
    source: 'model',
    type: l.type,
    color: l.color,
    intensity: l.intensity,
    range: l.range,
    position: l.position,
    direction: l.direction,
    ...(l.type === 'spot' ? { innerConeDeg: l.innerConeDeg, outerConeDeg: l.outerConeDeg } : {}),
  }));

  return {
    file: fileLabel,
    bytes: buf.length,
    sculta: {
      generator,
      isSculta: generator.toLowerCase().includes('sculta'),
      yUp,
      booleanApproximate: Boolean(gltf.asset?.extras?.boolean_approximate),
    },
    nodeCount: nodes.length,
    meshCount: meshes.length,
    instanceCount: totalInstances,
    primitiveCount,
    totalTriangles,
    totalVertices,
    hasAnyUV,
    allHaveUV: primitiveCount > 0 ? allHaveUV : false,
    hasAnyVertexColors,
    hasAnyEmbeddedTexture,
    bbox: {
      min: min.map((v) => roundN(v, 4)),
      max: max.map((v) => roundN(v, 4)),
      size: size.map((v) => roundN(v, 4)),
      center: center.map((v) => roundN(v, 4)),
      diagonal: roundN(diagonal, 4),
    },
    materials,
    unassignedParts,
    cameras,
    lights,
    warnings,
  };
}

export async function inspectScultaGlbFile(filePath) {
  const abs = path.resolve(filePath);
  let buf;
  try {
    buf = await fsp.readFile(abs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new LookdevError(ERROR_CODES.FILE_NOT_FOUND, `Model file not found: ${abs}`, {
        hint: 'Check the .glb file path or pass --root <workspace-dir>.',
      });
    }
    throw err;
  }
  return inspectScultaGlbBuffer(buf, abs);
}
