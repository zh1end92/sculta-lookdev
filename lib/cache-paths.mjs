import path from 'node:path';
import { WEIGHT_SOURCES } from './oidn.mjs';

/**
 * Single source of truth for effective resolution, asset cache directories/URLs,
 * OIDN cache directory/URL, and OIDN weight profile selection across CLI, server, and builder.
 */
export function getEffectiveResolution(recipe, explicitResolution) {
  const raw = explicitResolution || recipe?.defaultTextureResolution || recipe?.defaultHdriResolution || '2k';
  return String(raw).toLowerCase();
}

export function getAssetCacheDir(pkgRoot, resolution = '2k') {
  const res = String(resolution || '2k').toLowerCase();
  return res === '2k' ? path.join(pkgRoot, 'cache') : path.join(pkgRoot, `cache-${res}`);
}

export function getAssetCacheUrl(resolution = '2k') {
  const res = String(resolution || '2k').toLowerCase();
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
  const requestedFile = recipe?.render?.oidnWeights;
  if (requestedFile) {
    for (const [profile, spec] of Object.entries(WEIGHT_SOURCES)) {
      if (spec.file === requestedFile || profile === requestedFile) return profile;
    }
  }
  return 'balanced';
}
