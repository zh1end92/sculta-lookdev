import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveMaterialKey } from './constants.mjs';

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

function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function readAccessorFloats(gltf, bin, accessorIndex, expectedComponents) {
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc) return null;
  if (acc.sparse) {
    throw new Error(`Sparse glTF accessor (index ${accessorIndex}) is not supported by the zero-dependency GLB inspector`);
  }
  if (acc.bufferView == null || acc.componentType !== 5126) return null;
  const bv = gltf.bufferViews[acc.bufferView];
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
    throw new Error(`Sparse glTF index accessor (index ${accessorIndex}) is not supported by the zero-dependency GLB inspector`);
  }
  if (acc.bufferView == null) return null;
  const bv = gltf.bufferViews[acc.bufferView];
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

/** Iterates triangles for glTF primitive modes TRIANGLES (4), TRIANGLE_STRIP (5), and TRIANGLE_FAN (6). */
function forEachPrimitiveTriangle(mode, indices, vertCount, cb) {
  const count = indices ? indices.length : vertCount;
  const at = (k) => (indices ? indices[k] : k);

  if (mode === 4) {
    const triCount = Math.floor(count / 3);
    for (let t = 0; t < triCount; t++) {
      cb(at(t * 3), at(t * 3 + 1), at(t * 3 + 2));
    }
    return;
  }
  if (mode === 5) {
    for (let t = 0; t + 2 < count; t++) {
      const a = at(t);
      const b = at(t + 1);
      const c = at(t + 2);
      if (a === b || b === c || a === c) continue;
      if (t % 2 === 0) cb(a, b, c);
      else cb(b, a, c);
    }
    return;
  }
  if (mode === 6) {
    if (count < 3) return;
    const a = at(0);
    for (let t = 1; t + 1 < count; t++) {
      const b = at(t);
      const c = at(t + 1);
      if (a === b || b === c || a === c) continue;
      cb(a, b, c);
    }
  }
}

/**
 * Parses an uncompressed binary glTF 2.0 (`.glb`) buffer with zero external dependencies
 * and extracts world-space bounding box, material names, per-material surface areas,
 * triangle counts (TRIANGLES / TRIANGLE_STRIP / TRIANGLE_FAN), glTF-spec default PBR factors,
 * and UV presence.
 */
export function inspectGlbBuffer(buf, fileLabel = '<buffer>') {
  if (!Buffer.isBuffer(buf) || buf.length < 20) {
    throw new Error(`Invalid GLB file (too small): ${fileLabel}`);
  }
  if (buf.readUInt32LE(0) !== GLB_MAGIC) {
    throw new Error(`Not a valid binary GLB header: ${fileLabel}`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2) {
    throw new Error(`Unsupported glTF version ${version} (expected 2): ${fileLabel}`);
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
      gltf = JSON.parse(buf.subarray(dataStart, dataEnd).toString('utf8'));
    } else if (chunkType === CHUNK_BIN) {
      bin = buf.subarray(dataStart, dataEnd);
    }
    offset = dataStart + chunkLen;
  }

  if (!gltf) throw new Error(`Missing JSON chunk in GLB: ${fileLabel}`);

  const requiredExts = gltf.extensionsRequired || [];
  const blocked = requiredExts.filter((ext) => UNSUPPORTED_REQUIRED_EXTS.includes(ext));
  if (blocked.length > 0) {
    throw new Error(
      `Unsupported compressed GLB (${blocked.join(', ')}): ${fileLabel}. Export an uncompressed glTF 2.0 .glb first.`,
    );
  }

  const nodes = gltf.nodes || [];
  const meshes = gltf.meshes || [];
  const rawMats = gltf.materials || [];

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
  let totalTriangles = 0;
  let totalVertices = 0;
  let hasAnyUV = false;
  let allHaveUV = true;
  let primitiveCount = 0;

  function ensureMatEntry(matIndex, meshIndex, primitiveIndex) {
    const raw = matIndex != null ? rawMats[matIndex] : null;
    const displayName = resolveMaterialKey({
      explicitName: raw?.name,
      materialIndex: matIndex,
      meshIndex,
      primitiveIndex,
    });
    const isExplicit = Boolean(raw?.name && String(raw.name).trim());
    let entry = matMap.get(displayName);
    if (entry && entry.isExplicit !== isExplicit) {
      throw new Error(
        `Material key collision on "${displayName}": an explicit material name conflicts with a generated internal key.`,
      );
    }
    if (!entry) {
      const pbr = raw?.pbrMetallicRoughness || {};
      // Per glTF 2.0 spec (section 5.22): baseColorFactor defaults to [1,1,1,1], metallicFactor=1, roughnessFactor=1
      const bcf = pbr.baseColorFactor || [1.0, 1.0, 1.0, 1.0];
      const ef = raw?.emissiveFactor || [0, 0, 0];
      entry = {
        name: displayName,
        isExplicit,
        materialIndex: matIndex ?? null,
        triangles: 0,
        area: 0,
        hasUV: false,
        allHaveUV: true,
        baseColor: [
          Number(linearToSrgb(bcf[0]).toFixed(3)),
          Number(linearToSrgb(bcf[1]).toFixed(3)),
          Number(linearToSrgb(bcf[2]).toFixed(3)),
        ],
        alpha: Number((bcf[3] ?? 1.0).toFixed(3)),
        metallic: Number((pbr.metallicFactor ?? 1.0).toFixed(3)),
        roughness: Number((pbr.roughnessFactor ?? 1.0).toFixed(3)),
        emissive: ef.some((v) => v > 0.001) ? ef.map((v) => Number(v.toFixed(3))) : null,
      };
      matMap.set(displayName, entry);
    }
    return entry;
  }

  function visitNode(nodeIdx, parentWorld) {
    const node = nodes[nodeIdx];
    if (!node) return;
    const local = node.matrix ? node.matrix : mat4FromTRS(node.translation, node.rotation, node.scale);
    const world = mat4Multiply(parentWorld, local);

    if (node.mesh != null && meshes[node.mesh]) {
      const mesh = meshes[node.mesh];
      const prims = mesh.primitives || [];
      for (let primIdx = 0; primIdx < prims.length; primIdx++) {
        const prim = prims[primIdx];
        if (prim.extensions?.KHR_draco_mesh_compression || prim.extensions?.EXT_meshopt_compression) {
          throw new Error(`Unsupported compressed mesh primitive in ${fileLabel}. Export an uncompressed glTF 2.0 .glb first.`);
        }
        primitiveCount++;
        const pos = readAccessorFloats(gltf, bin, prim.attributes?.POSITION, 3);
        const uvPresent = prim.attributes?.TEXCOORD_0 != null;
        if (uvPresent) hasAnyUV = true;
        else allHaveUV = false;

        const matEntry = ensureMatEntry(prim.material, node.mesh, primIdx);
        if (uvPresent) matEntry.hasUV = true;
        else matEntry.allHaveUV = false;

        if (!pos) continue;
        const vertCount = pos.length / 3;
        totalVertices += vertCount;

        const worldPos = new Float32Array(pos.length);
        for (let i = 0; i < vertCount; i++) {
          const [wx, wy, wz] = transformPoint(world, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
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

        const mode = prim.mode ?? 4; // 4 = TRIANGLES, 5 = TRIANGLE_STRIP, 6 = TRIANGLE_FAN
        if (mode === 4 || mode === 5 || mode === 6) {
          const indices = prim.indices != null ? readIndices(gltf, bin, prim.indices) : null;
          let primTris = 0;
          let area = 0;
          forEachPrimitiveTriangle(mode, indices, vertCount, (i0, i1, i2) => {
            if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) return;
            primTris++;
            const ax = worldPos[i0 * 3], ay = worldPos[i0 * 3 + 1], az = worldPos[i0 * 3 + 2];
            const e1x = worldPos[i1 * 3] - ax, e1y = worldPos[i1 * 3 + 1] - ay, e1z = worldPos[i1 * 3 + 2] - az;
            const e2x = worldPos[i2 * 3] - ax, e2y = worldPos[i2 * 3 + 1] - ay, e2z = worldPos[i2 * 3 + 2] - az;
            const cx = e1y * e2z - e1z * e2y;
            const cy = e1z * e2x - e1x * e2z;
            const cz = e1x * e2y - e1y * e2x;
            area += 0.5 * Math.hypot(cx, cy, cz);
          });
          totalTriangles += primTris;
          matEntry.triangles += primTris;
          matEntry.area += area;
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
  const diagonal = Math.hypot(size[0], size[1], size[2]);

  const materials = [...matMap.values()]
    .map(({ isExplicit: _unused, ...m }) => ({ ...m, area: Number(m.area.toFixed(3)) }))
    .sort((a, b) => b.area - a.area);

  return {
    file: fileLabel,
    bytes: buf.length,
    generator: gltf.asset?.generator || 'unknown',
    nodeCount: nodes.length,
    meshCount: meshes.length,
    primitiveCount,
    totalTriangles,
    totalVertices,
    hasAnyUV,
    allHaveUV: primitiveCount > 0 ? allHaveUV : false,
    bbox: {
      min: min.map((v) => Number(v.toFixed(4))),
      max: max.map((v) => Number(v.toFixed(4))),
      size: size.map((v) => Number(v.toFixed(4))),
      center: center.map((v) => Number(v.toFixed(4))),
      diagonal: Number(diagonal.toFixed(4)),
    },
    materials,
  };
}

export async function inspectGlbFile(filePath) {
  const abs = path.resolve(filePath);
  const buf = await fsp.readFile(abs);
  return inspectGlbBuffer(buf, abs);
}
