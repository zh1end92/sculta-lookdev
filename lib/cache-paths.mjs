import path from 'node:path';
import { resolveOidnWeightSpec } from './constants.mjs';

export const DEFAULT_RECIPE_RESOLUTION = '2k';
export const DEFAULT_BUILD_RESOLUTION = '1k';

/**
 * Single source of truth for effective resolution, asset cache directories/URLs,
 * OIDN cache directory/URL, and OIDN profile selection across CLI, server, and builder.
 *
 * Note: `fetch`/`validate`/`serve`/`render` default to `DEFAULT_RECIPE_RESOLUTION` (`2k`),
 * while `build` intentionally defaults to `DEFAULT_BUILD_RESOLUTION` (`1k`) for compact static sites.
 */
export function getEffectiveResolution(recipe, explicitResolution, fallbackDefault = DEFAULT_RECIPE_RESOLUTION) {
  const raw = explicitResolution || recipe?.defaultTextureResolution || recipe?.defaultHdriResolution || fallbackDefault;
  return String(raw).toLowerCase();
}

export function getAssetCacheDir(pkgRoot, resolution = DEFAULT_RECIPE_RESOLUTION) {
  const res = String(resolution || DEFAULT_RECIPE_RESOLUTION).toLowerCase();
  return res === '2k' ? path.join(pkgRoot, 'cache') : path.join(pkgRoot, `cache-${res}`);
}

export function getAssetCacheUrl(resolution = DEFAULT_RECIPE_RESOLUTION) {
  const res = String(resolution || DEFAULT_RECIPE_RESOLUTION).toLowerCase();
  return res === '2k' ? '/sculta-lookdev/cache' : `/sculta-lookdev/cache-${res}`;
}

/** OIDN weights always reside in `<pkgRoot>/cache/oidn/` regardless of texture resolution. */
export function getOidnCacheDir(pkgRoot) {
  return path.join(pkgRoot, 'cache');
}

export function getOidnBaseUrl() {
  return '/sculta-lookdev/cache';
}

/** Derives the OIDN profile (`'balanced'` | `'small'`) from `recipe.render.oidnWeights`. */
export function getOidnProfileForRecipe(recipe) {
  const spec = resolveOidnWeightSpec(recipe?.render?.oidnWeights);
  if (!spec.isKnown) {
    throw new Error(
      `Unsupported render.oidnWeights "${spec.file}". Expected "balanced", "small", "rt_hdr_alb_nrm.tza", or "rt_hdr_alb_nrm_small.tza".`,
    );
  }
  return spec.profile;
}
