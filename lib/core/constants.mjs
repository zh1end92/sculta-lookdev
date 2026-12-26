/**
 * Shared zero-dependency constants used by both Node (`lib/core/`, `lib/runtime/`)
 * and browser (`lib/engine/`) modules so enums and whitelists have ONE source of truth.
 */

/** Returns true iff `key` is an own string property of `obj` (immune to Object.prototype keys like `toString`). */
export function hasOwn(obj, key) {
  return Boolean(obj && typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key));
}

/** Reads an own string property from `obj`, returning `undefined` for inherited Object.prototype keys. */
export function ownGet(obj, key) {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

export const VALID_UV_MODES = Object.freeze(['auto', 'box', 'cylindrical', 'spherical', 'keep']);
export const VALID_BACKDROP_STYLES = Object.freeze(['none', 'plane', 'cyclorama']);
export const VALID_LIGHT_TYPES = Object.freeze(['point', 'spot', 'rect']);
export const VALID_MODEL_LIGHTS = Object.freeze(['keep', 'ignore']);
export const VALID_MATERIAL_SOURCES = Object.freeze(['procedural', 'polyhaven']);
export const STANDARD_VIEW_NAMES = Object.freeze(['front', 'right', 'back', 'left', 'hero', 'top']);
export const VIEW_PRESET_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    '4': Object.freeze(['front', 'right', 'back', 'left']),
    quad: Object.freeze(['front', 'right', 'back', 'left']),
    hero4: Object.freeze(['hero', 'right', 'back', 'top']),
  }),
);
export const MIN_TURNTABLE_STEPS = 2;
export const MAX_TURNTABLE_STEPS = 36;

export const VALID_MATERIAL_FIELDS = Object.freeze([
  'preset',
  'source',
  'polyhaven',
  'procedural',
  'uvMode',
  'tileSizeMeters',
  'uvRotateDeg',
  'tint',
  'emissive',
  'emissiveIntensity',
  'roughness',
  'metalness',
  'transmission',
  'ior',
  'thickness',
  'attenuationColor',
  'attenuationDistance',
  'clearcoat',
  'clearcoatRoughness',
  'sheen',
  'sheenRoughness',
  'sheenColor',
  'anisotropy',
  'anisotropyRotation',
  'normalScale',
  'vertexColors',
  'useDiffuse',
  'useNormal',
  'useRoughness',
  'preserveEmbeddedMap',
  'indoorGlow',
  'dayReflective',
  'dayTint',
  'dayMetalness',
]);
