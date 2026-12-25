/**
 * Pure browser- and Node-safe schema enums, OIDN weight profile mapping,
 * and collision-free canonical glTF material identity helpers.
 */
export const VALID_UV_MODES = Object.freeze(['auto', 'box', 'keep']);
export const VALID_LIGHT_TYPES = Object.freeze(['point', 'spot', 'rect']);

export const OIDN_WEIGHT_FILES = Object.freeze({
  balanced: 'rt_hdr_alb_nrm.tza',
  small: 'rt_hdr_alb_nrm_small.tza',
});

/**
 * Resolves `recipe.render.oidnWeights` (profile alias `'balanced'`/`'small'` OR full `.tza` filename)
 * into a canonical `{ profile, file, isKnown }` descriptor shared by CLI, builder, and runtime engine.
 */
export function resolveOidnWeightSpec(value) {
  if (value === undefined || value === null || value === '') {
    return { profile: 'balanced', file: OIDN_WEIGHT_FILES.balanced, isKnown: true };
  }
  const raw = String(value).trim();
  if (Object.prototype.hasOwnProperty.call(OIDN_WEIGHT_FILES, raw)) {
    return { profile: raw, file: OIDN_WEIGHT_FILES[raw], isKnown: true };
  }
  for (const [profile, file] of Object.entries(OIDN_WEIGHT_FILES)) {
    if (file === raw) return { profile, file, isKnown: true };
  }
  return { profile: null, file: raw, isKnown: false };
}

/**
 * Canonical collision-free material key shared by `glb-inspect.mjs`, recipes,
 * `recipe-validate.mjs`, and runtime `lookdev-engine.mjs` (via Three.js `GLTFLoader` `parser.associations`).
 *
 * - Named glTF materials use their exact raw (unsanitized) trimmed `gltf.materials[i].name`.
 * - Unnamed glTF materials use `@mat:<materialIndex>` (cannot collide with `"material_0"`).
 * - Primitives without an assigned glTF material use `@mesh:<meshIndex>:prim:<primitiveIndex>`
 *   (immune to Three.js `GLTFLoader` name sanitization like `"House Node.001" -> "House_Node001"`
 *   or synthetic `"mesh_0"` names).
 */
export function resolveMaterialKey({ explicitName, materialIndex, meshIndex, primitiveIndex } = {}) {
  const cleanName = typeof explicitName === 'string' ? explicitName.trim() : '';
  if (cleanName) return cleanName;
  if (materialIndex != null && Number.isInteger(materialIndex) && materialIndex >= 0) {
    return `@mat:${materialIndex}`;
  }
  if (meshIndex != null && Number.isInteger(meshIndex) && meshIndex >= 0) {
    const pIdx = Number.isInteger(primitiveIndex) && primitiveIndex >= 0 ? primitiveIndex : 0;
    return `@mesh:${meshIndex}:prim:${pIdx}`;
  }
  return '@unassigned:default';
}

/**
 * Resolves the canonical material key for a mesh loaded by Three.js `GLTFLoader`,
 * reading raw unsanitized glTF metadata from `gltf.parser.associations` and `gltf.parser.json`
 * so inspector, validator, and runtime engine ALWAYS agree 100%.
 */
export function resolveLoadedMeshMaterialKey(mesh, gltfParser = null) {
  const rawMat = mesh?.material;
  const matAssoc = rawMat ? gltfParser?.associations?.get(rawMat) : null;
  const materialIndex = Number.isInteger(matAssoc?.materials) ? matAssoc.materials : null;
  const rawGltfMatName =
    materialIndex != null ? gltfParser?.json?.materials?.[materialIndex]?.name : undefined;

  const meshAssoc = gltfParser?.associations?.get(mesh);
  const meshIndex = Number.isInteger(meshAssoc?.meshes) ? meshAssoc.meshes : null;
  const primitiveIndex = Number.isInteger(meshAssoc?.primitives) ? meshAssoc.primitives : 0;

  return resolveMaterialKey({
    explicitName: rawGltfMatName !== undefined ? rawGltfMatName : rawMat?.name,
    materialIndex,
    meshIndex,
    primitiveIndex,
  });
}
