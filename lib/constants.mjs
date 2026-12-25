/**
 * Pure browser- and Node-safe schema enums & canonical material identity helper
 * shared across GLB inspection, recipe generation, validation, box UV, and runtime engine.
 */
export const VALID_UV_MODES = Object.freeze(['auto', 'box', 'keep']);
export const VALID_LIGHT_TYPES = Object.freeze(['point', 'spot', 'rect']);

/**
 * Canonical material key shared by `glb-inspect.mjs`, generated recipes,
 * `recipe-validate.mjs`, and runtime `lookdev-engine.mjs` (via `GLTFLoader` `parser.associations`).
 *
 * - Named glTF materials use their trimmed `material.name`.
 * - Unnamed glTF materials with a glTF `materialIndex` use `"material_<index>"` so inspector,
 *   validator, and Three.js `GLTFLoader` always agree regardless of Three.js mesh suffixing.
 * - Primitives without an assigned glTF material fall back to `meshName || 'default'`.
 */
export function resolveMaterialKey({ explicitName, materialIndex, meshName } = {}) {
  const cleanName = typeof explicitName === 'string' ? explicitName.trim() : '';
  if (cleanName) return cleanName;
  if (materialIndex != null && Number.isInteger(materialIndex) && materialIndex >= 0) {
    return `material_${materialIndex}`;
  }
  const cleanMesh = typeof meshName === 'string' ? meshName.trim() : '';
  return cleanMesh || 'default';
}

/**
 * Resolves the canonical material key for a mesh loaded by Three.js `GLTFLoader`,
 * matching `inspectGlbBuffer()` for both named and unnamed glTF materials.
 */
export function resolveLoadedMeshMaterialKey(mesh, gltfParser = null) {
  const rawMat = mesh?.material;
  const matAssoc = rawMat ? gltfParser?.associations?.get(rawMat) : null;
  const materialIndex = Number.isInteger(matAssoc?.materials) ? matAssoc.materials : null;
  const meshAssoc = gltfParser?.associations?.get(mesh);
  const rawMeshName = Number.isInteger(meshAssoc?.meshes)
    ? gltfParser?.json?.meshes?.[meshAssoc.meshes]?.name
    : undefined;
  return resolveMaterialKey({
    explicitName: rawMat?.name,
    materialIndex,
    meshName: rawMeshName || mesh?.name,
  });
}
