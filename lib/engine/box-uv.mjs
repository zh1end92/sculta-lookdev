import { VALID_UV_MODES } from '../core/constants.mjs';

const TWO_PI = Math.PI * 2;

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function rotateUv(u, v, cosR, sinR) {
  return [u * cosR - v * sinR, u * sinR + v * cosR];
}

/**
 * Unwraps seam-crossing cylindrical/spherical U coordinates for a single triangle
 * so triangles straddling the +/-PI azimuth boundary interpolate continuously across
 * an exact integer tile repeat without stretching.
 */
function unwrapTriangleSeam(uVals, poleFlags, period) {
  const half = period * 0.5;
  let minU = Infinity;
  let maxU = -Infinity;
  for (let k = 0; k < 3; k++) {
    if (poleFlags && poleFlags[k]) continue;
    if (uVals[k] < minU) minU = uVals[k];
    if (uVals[k] > maxU) maxU = uVals[k];
  }
  if (Number.isFinite(minU) && maxU - minU > half) {
    for (let k = 0; k < 3; k++) {
      if (poleFlags && poleFlags[k]) continue;
      if (uVals[k] < 0) uVals[k] += period;
    }
  }
  if (poleFlags && (poleFlags[0] || poleFlags[1] || poleFlags[2])) {
    let sum = 0;
    let cnt = 0;
    for (let k = 0; k < 3; k++) {
      if (!poleFlags[k]) {
        sum += uVals[k];
        cnt++;
      }
    }
    const meanU = cnt > 0 ? sum / cnt : 0;
    for (let k = 0; k < 3; k++) {
      if (poleFlags[k]) uVals[k] = meanU;
    }
  }
}

/**
 * Metric World-Space UV Projector for Sculta GLB meshes.
 *
 * - "auto" (default): preserves existing `TEXCOORD_0` UVs (e.g. Sculta 0.5.0 `box_uv()` / `unwrap()`);
 *   projects 1:1 meter-scale world-space box UVs only when missing.
 * - "box": projects metric world-space tri-axial box UVs (1 UV unit = `tileSizeMeters` meters).
 * - "cylindrical": projects seamless world-space cylindrical UVs around the mesh Y axis with
 *   integer circumferential wrapping, seam-triangle unwrapping, and planar top/bottom cap projection.
 * - "spherical": projects seamless world-space spherical UVs with integer azimuthal wrapping,
 *   seam-triangle unwrapping, and polar midpoint stabilization.
 * - "keep": never overwrites UVs; only ensures normals/tangents exist when UVs are already present.
 */
export function applyMetricBoxUVs(THREE, mesh, tileSizeMeters = 1.0, uvRotateDeg = 0, uvMode = 'auto') {
  const mode = VALID_UV_MODES.includes(uvMode) ? uvMode : 'auto';
  let geom = mesh.geometry;
  if (!geom || !geom.attributes.position) {
    return { modeApplied: 'skipped', vertexCount: 0 };
  }

  const hasExistingUV = Boolean(geom.attributes.uv && geom.attributes.uv.count > 0);
  if (mode === 'keep' || (mode === 'auto' && hasExistingUV)) {
    if (!geom.attributes.normal) geom.computeVertexNormals();
    if (hasExistingUV && geom.index && !geom.attributes.tangent) {
      try {
        geom.computeTangents();
      } catch {
        // WebGPUPathTracer also auto-generates missing tangents
      }
    }
    return { modeApplied: hasExistingUV ? 'kept' : 'skipped', vertexCount: geom.attributes.position.count };
  }

  if (geom.index) {
    geom = geom.toNonIndexed();
    mesh.geometry = geom;
  }

  if (!geom.attributes.normal) {
    geom.computeVertexNormals();
  }

  mesh.updateWorldMatrix(true, false);
  const worldMat = mesh.matrixWorld;
  const normalMat = new THREE.Matrix3().getNormalMatrix(worldMat);

  const posAttr = geom.attributes.position;
  const count = posAttr.count;
  const uvs = new Float32Array(count * 2);

  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();
  const p2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const faceN = new THREE.Vector3();

  const invTile = 1.0 / Math.max(1e-4, tileSizeMeters);
  const rad = (uvRotateDeg * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);

  const resolvedMode = mode === 'auto' ? 'box' : mode;

  if (resolvedMode === 'cylindrical' || resolvedMode === 'spherical') {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const tmp = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      tmp.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
      if (tmp.x < minX) minX = tmp.x;
      if (tmp.y < minY) minY = tmp.y;
      if (tmp.z < minZ) minZ = tmp.z;
      if (tmp.x > maxX) maxX = tmp.x;
      if (tmp.y > maxY) maxY = tmp.y;
      if (tmp.z > maxZ) maxZ = tmp.z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const radiusXZ = Math.max(1e-4, 0.25 * ((maxX - minX) + (maxZ - minZ)));
    const radiusSph = Math.max(1e-4, ((maxX - minX) + (maxY - minY) + (maxZ - minZ)) / 6);
    const refRadius = resolvedMode === 'cylindrical' ? radiusXZ : radiusSph;
    const circumRepeats = Math.max(1, Math.round(TWO_PI * refRadius * invTile));
    const vSpanSph = Math.PI * radiusSph * invTile;
    const poleEps = 1e-5 * radiusSph;

    const uTri = [0, 0, 0];
    const vTri = [0, 0, 0];
    const poleTri = [false, false, false];

    for (let i = 0; i < count; i += 3) {
      p0.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
      p1.fromBufferAttribute(posAttr, i + 1).applyMatrix4(worldMat);
      p2.fromBufferAttribute(posAttr, i + 2).applyMatrix4(worldMat);
      const pts = [p0, p1, p2];

      if (resolvedMode === 'cylindrical') {
        e1.subVectors(p1, p0);
        e2.subVectors(p2, p0);
        faceN.crossVectors(e1, e2);
        if (faceN.lengthSq() < 1e-12 && geom.attributes.normal) {
          faceN.fromBufferAttribute(geom.attributes.normal, i).applyMatrix3(normalMat);
        }
        faceN.normalize();

        if (Math.abs(faceN.y) > 0.85) {
          for (let k = 0; k < 3; k++) {
            uTri[k] = (pts[k].x - cx) * invTile;
            vTri[k] = (pts[k].z - cz) * invTile;
          }
        } else {
          for (let k = 0; k < 3; k++) {
            const dx = pts[k].x - cx;
            const dz = pts[k].z - cz;
            poleTri[k] = Math.hypot(dx, dz) < 1e-5 * radiusXZ;
            uTri[k] = (Math.atan2(dx, dz) / TWO_PI) * circumRepeats;
            vTri[k] = (pts[k].y - cy) * invTile;
          }
          unwrapTriangleSeam(uTri, poleTri, circumRepeats);
        }
      } else {
        for (let k = 0; k < 3; k++) {
          const dx = pts[k].x - cx;
          const dy = pts[k].y - cy;
          const dz = pts[k].z - cz;
          const len = Math.hypot(dx, dy, dz) || 1;
          poleTri[k] = Math.hypot(dx, dz) < poleEps;
          uTri[k] = (Math.atan2(dx, dz) / TWO_PI) * circumRepeats;
          const phi = Math.acos(clamp(dy / len, -1, 1));
          vTri[k] = (1 - phi / Math.PI) * vSpanSph;
        }
        unwrapTriangleSeam(uTri, poleTri, circumRepeats);
      }

      for (let k = 0; k < 3; k++) {
        let u = uTri[k];
        let v = vTri[k];
        if (uvRotateDeg !== 0) {
          [u, v] = rotateUv(u, v, cosR, sinR);
        }
        const idx = (i + k) * 2;
        uvs[idx] = u;
        uvs[idx + 1] = v;
      }
    }

    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    return { modeApplied: resolvedMode, vertexCount: count };
  }

  for (let i = 0; i < count; i += 3) {
    p0.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
    p1.fromBufferAttribute(posAttr, i + 1).applyMatrix4(worldMat);
    p2.fromBufferAttribute(posAttr, i + 2).applyMatrix4(worldMat);

    e1.subVectors(p1, p0);
    e2.subVectors(p2, p0);
    faceN.crossVectors(e1, e2);
    if (faceN.lengthSq() < 1e-12 && geom.attributes.normal) {
      faceN.fromBufferAttribute(geom.attributes.normal, i).applyMatrix3(normalMat);
    }
    faceN.normalize();

    const ax = Math.abs(faceN.x);
    const ay = Math.abs(faceN.y);
    const az = Math.abs(faceN.z);

    const pts = [p0, p1, p2];
    for (let k = 0; k < 3; k++) {
      const p = pts[k];
      let u, v;
      if (ay >= ax && ay >= az) {
        u = p.x * invTile;
        v = p.z * invTile;
      } else if (ax >= ay && ax >= az) {
        u = p.z * invTile;
        v = p.y * invTile;
      } else {
        u = p.x * invTile;
        v = p.y * invTile;
      }

      if (uvRotateDeg !== 0) {
        [u, v] = rotateUv(u, v, cosR, sinR);
      }

      const idx = (i + k) * 2;
      uvs[idx] = u;
      uvs[idx + 1] = v;
    }
  }

  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return { modeApplied: 'box', vertexCount: count };
}
