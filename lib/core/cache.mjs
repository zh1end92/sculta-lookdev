import path from 'node:path';
import { ERROR_CODES, LookdevError } from './errors.mjs';

/**
 * Single source of truth for resolution defaults, cache layout, and OIDN weight policy.
 *
 * Layout under `<pkgRoot>/cache/`:
 *   cache/
 *     oidn/rt_hdr_alb_nrm.tza
 *     polyhaven/textures/<assetId>/<res>/
 *     polyhaven/hdris/<assetId>/<res>/
 */
export const DEFAULT_RESOLUTION = '1k';
export const VALID_RESOLUTIONS = Object.freeze(['1k', '2k', '4k']);

export const OIDN_WEIGHT_FILE = 'rt_hdr_alb_nrm.tza';
export const OIDN_WEIGHT_SHA256 = 'e586ef2ff48d7fbb7611986405220ed8fc5c13ca79bfc40be4dc742fbf959e1a';
export const CACHE_URL_PREFIX = '/sculta-lookdev/cache';

export function normalizeResolution(value) {
  const res = String(value ?? DEFAULT_RESOLUTION).trim().toLowerCase();
  if (!VALID_RESOLUTIONS.includes(res)) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid resolution "${value}". Expected one of: ${VALID_RESOLUTIONS.join(', ')}.`,
      { hint: `Pass --res ${DEFAULT_RESOLUTION} or --res 2k.` },
    );
  }
  return res;
}

/** Single resolution precedence across all commands: CLI flag > recipe.resolution > DEFAULT_RESOLUTION. */
export function getEffectiveResolution(recipe, explicitResolution) {
  if (explicitResolution !== undefined && explicitResolution !== null && explicitResolution !== '') {
    return normalizeResolution(explicitResolution);
  }
  if (recipe?.resolution !== undefined && recipe.resolution !== null && recipe.resolution !== '') {
    return normalizeResolution(recipe.resolution);
  }
  return DEFAULT_RESOLUTION;
}

export function getCacheRoot(pkgRoot) {
  const override = typeof process !== 'undefined' ? process.env?.SCULTA_CACHE_DIR : '';
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(path.resolve(pkgRoot), 'cache');
}

export function getOidnWeightPath(pkgRoot) {
  return path.join(getCacheRoot(pkgRoot), 'oidn', OIDN_WEIGHT_FILE);
}

export function getOidnWeightUrl() {
  return `${CACHE_URL_PREFIX}/oidn/${OIDN_WEIGHT_FILE}`;
}

export function getPolyhavenAssetDir(pkgRoot, kind, assetId, resolution = DEFAULT_RESOLUTION) {
  const res = normalizeResolution(resolution);
  return path.join(getCacheRoot(pkgRoot), 'polyhaven', kind, assetId, res);
}

export function getPolyhavenAssetUrl(kind, assetId, resolution, filename) {
  const res = normalizeResolution(resolution);
  return `${CACHE_URL_PREFIX}/polyhaven/${kind}/${assetId}/${res}/${filename}`;
}
