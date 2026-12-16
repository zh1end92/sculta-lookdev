/**
 * Metric World-Space Box / Triplanar UV Projector for untextured CAD / Sculta GLB meshes.
 *
 * Converts indexed or non-indexed BufferGeometry into clean non-indexed geometry
 * with true metric UVs (1 UV unit = `tileSizeMeters` meters) projected along each
 * triangle's dominant world-space axis (X, Y, or Z), eliminating texture stretching
 * on arbitrary boxes, sloped roofs, gables, cylinders, and bevels.
 */
export function applyMetricBoxUVs(THREE, mesh, tileSizeMeters = 1.0, uvRotateDeg = 0) {
  let geom = mesh.geometry;
  if (!geom || !geom.attributes.position) return;

  // Convert to non-indexed so every triangle gets crisp seam-free face-aligned UVs & tangents
  if (geom.index) {
    geom = geom.toNonIndexed();
    mesh.geometry = geom;
  }

  // Ensure vertex normals exist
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

  for (let i = 0; i < count; i += 3) {
    p0.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
    p1.fromBufferAttribute(posAttr, i + 1).applyMatrix4(worldMat);
    p2.fromBufferAttribute(posAttr, i + 2).applyMatrix4(worldMat);

    // True geometric triangle normal in world space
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
        // Horizontal / sloped roof or floor (Y-up in glTF): project XZ
        u = p.x * invTile;
        v = p.z * invTile;
      } else if (ax >= ay && ax >= az) {
        // Side wall (±X normal): project ZY
        u = p.z * invTile;
        v = p.y * invTile;
      } else {
        // Front / back wall (±Z normal): project XY
        u = p.x * invTile;
        v = p.y * invTile;
      }

      if (uvRotateDeg !== 0) {
        const ru = u * cosR - v * sinR;
        const rv = u * sinR + v * cosR;
        u = ru;
        v = rv;
      }

      const idx = (i + k) * 2;
      uvs[idx] = u;
      uvs[idx + 1] = v;
    }
  }

  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  // Recompute smooth-enough or flat normals cleanly, then generate tangents for normal maps
  try {
    geom.computeTangents();
  } catch {
    // WebGPUPathTracer also auto-generates missing tangents if needed
  }
}
