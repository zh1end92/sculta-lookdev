import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './hash.mjs';
import { DEFAULT_RECIPE_RESOLUTION } from './cache-paths.mjs';

const API_BASE = 'https://api.polyhaven.com';
const USER_AGENT = 'sculta-lookdev/0.1.0 (https://github.com/zh1end92/sculta-lookdev)';

/** Validates binary file header magic bytes so truncated/HTML error pages never poison the cache. */
export function verifyMagicBytes(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  const e = ext.toLowerCase().replace(/^\./, '');
  if (e === 'jpg' || e === 'jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (e === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (e === 'hdr') {
    const head = buf.subarray(0, 12).toString('ascii');
    return head.startsWith('#?RADIANCE') || head.startsWith('#?RGBE');
  }
  return buf.length > 0;
}

/**
 * Returns a cloned recipe with all Poly Haven texture/HDRI resolutions overridden
 * when `resolution` is specified (`'1k'`, `'2k'`, etc.).
 */
export function applyResolutionOverride(recipe, resolution) {
  const out = structuredClone(recipe);
  if (!resolution) return out;
  out.defaultTextureResolution = resolution;
  out.defaultHdriResolution = resolution;
  for (const m of Object.values(out.materials || {})) {
    if (m && m.polyhaven) m.resolution = resolution;
  }
  for (const e of Object.values(out.environments || {})) {
    if (e && e.polyhaven) e.resolution = resolution;
  }
  return out;
}

async function verifyCachedFile(filePath, expectedSha256 = null) {
  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath);
  if (!verifyMagicBytes(buf, ext)) {
    throw new Error(`Invalid file header for ${filePath}`);
  }
  const actualHash = sha256Hex(buf);
  if (expectedSha256 && actualHash !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${filePath} (expected ${expectedSha256}, got ${actualHash})`);
  }
  return { bytes: buf.length, sha256: actualHash };
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Poly Haven API ${res.status} for ${url}`);
  return res.json();
}

async function downloadVerified(url, destPath, expectedSha256 = null) {
  try {
    const check = await verifyCachedFile(destPath, expectedSha256);
    return { path: destPath, cached: true, ...check };
  } catch {
    // missing or corrupt -> re-download
  }
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Download ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = path.extname(destPath);
  if (!verifyMagicBytes(buf, ext)) {
    throw new Error(`Downloaded payload failed ${ext} magic-byte check: ${url}`);
  }
  const actualHash = sha256Hex(buf);
  if (expectedSha256 && actualHash !== expectedSha256) {
    throw new Error(`Downloaded payload failed SHA-256 check: ${url}`);
  }
  await fs.writeFile(destPath, buf);
  return { path: destPath, cached: false, bytes: buf.length, sha256: actualHash };
}

function pickUrl(filesJson, mapKeys, resOrder = ['2k', '1k'], extOrder = ['jpg', 'png']) {
  for (const key of mapKeys) {
    const mapObj = filesJson[key];
    if (!mapObj) continue;
    for (const res of resOrder) {
      const resObj = mapObj[res];
      if (!resObj) continue;
      for (const ext of extOrder) {
        if (resObj[ext]?.url) return { url: resObj[ext].url, ext, res, key };
      }
    }
  }
  return null;
}

async function tryVerifyTextureDir(assetDir, assetId, resolution, { offline = false } = {}) {
  const manifestPath = path.join(assetDir, 'manifest.json');
  const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (existing.resolution !== resolution || !existing.files?.diffuse) {
    throw new Error(`Cached resolution mismatch (have ${existing.resolution || 'none'}, need ${resolution})`);
  }

  let backfilled = false;
  const shaMap = existing.sha256 && typeof existing.sha256 === 'object' ? { ...existing.sha256 } : {};

  for (const [slot, fname] of Object.entries(existing.files)) {
    const expected = shaMap[slot] || null;
    if (offline && !expected) {
      throw new Error(
        `Legacy cache manifest for texture "${assetId}" (${resolution}) is missing sha256 for "${slot}". Re-run fetch online to backfill checksums.`,
      );
    }
    const check = await verifyCachedFile(path.join(assetDir, fname), expected);
    if (!expected) {
      shaMap[slot] = check.sha256;
      backfilled = true;
    }
  }

  if (backfilled && !offline) {
    existing.sha256 = shaMap;
    await fs.writeFile(manifestPath, JSON.stringify(existing, null, 2));
  }
  return { manifest: existing, assetDir };
}

async function tryVerifyHdriDir(assetDir, assetId, resolution, { offline = false } = {}) {
  const manifestPath = path.join(assetDir, 'manifest.json');
  const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (existing.resolution !== resolution || !existing.file) {
    throw new Error(`Cached resolution mismatch (have ${existing.resolution || 'none'}, need ${resolution})`);
  }

  const expected = existing.sha256 || null;
  if (offline && !expected) {
    throw new Error(
      `Legacy cache manifest for HDRI "${assetId}" (${resolution}) is missing sha256. Re-run fetch online to backfill checksums.`,
    );
  }
  const check = await verifyCachedFile(path.join(assetDir, existing.file), expected);
  if (!expected && !offline) {
    existing.sha256 = check.sha256;
    await fs.writeFile(manifestPath, JSON.stringify(existing, null, 2));
  }
  return { manifest: existing, assetDir };
}

/**
 * Fetches (or strictly verifies offline) CC0 PBR texture maps (Diffuse, Normal GL, Roughness)
 * from Poly Haven and caches them locally under `<cacheDir>/textures/<assetId>/`.
 */
export async function fetchTextureAsset(
  assetId,
  cacheDir,
  resolution = '1k',
  { offline = false, fallbackCacheDirs = [] } = {},
) {
  const resOrder = resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const candidateDirs = [cacheDir, ...fallbackCacheDirs.filter((d) => d && d !== cacheDir)];
  let lastErr = null;

  for (const dir of candidateDirs) {
    const assetDir = path.join(dir, 'textures', assetId);
    try {
      const hit = await tryVerifyTextureDir(assetDir, assetId, resolution, { offline });
      return { ...hit.manifest, cachePath: hit.assetDir };
    } catch (err) {
      if (!lastErr) lastErr = err;
    }
  }

  if (offline) {
    throw new Error(
      `Offline mode: texture "${assetId}" (${resolution}) missing or invalid in ${path.join(cacheDir, 'textures', assetId)}: ${lastErr?.message || 'not cached'}. Run "sculta-lookdev fetch <recipe> --res ${resolution}" first.`,
    );
  }

  const assetDir = path.join(cacheDir, 'textures', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');
  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`);
  const diff = pickUrl(filesJson, ['Diffuse', 'diffuse', 'albedo'], resOrder, ['jpg', 'png']);
  const norm = pickUrl(filesJson, ['nor_gl', 'Normal'], resOrder, ['jpg', 'png']);
  const rough = pickUrl(filesJson, ['Rough', 'roughness'], resOrder, ['jpg', 'png']);

  if (!diff) throw new Error(`Poly Haven texture "${assetId}" missing Diffuse map`);

  const out = { id: assetId, resolution, license: 'CC0', source: `https://polyhaven.com/a/${assetId}`, files: {}, sha256: {} };

  const tasks = [
    ['diffuse', diff],
    ['normal', norm],
    ['roughness', rough],
  ].filter(([, info]) => Boolean(info));

  await Promise.all(
    tasks.map(async ([slot, info]) => {
      const filename = `${slot}.${info.ext}`;
      const infoRes = await downloadVerified(info.url, path.join(assetDir, filename));
      out.files[slot] = filename;
      out.sha256[slot] = infoRes.sha256;
    }),
  );

  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(out, null, 2));
  return { ...out, cachePath: assetDir };
}

/**
 * Fetches (or strictly verifies offline) a CC0 equirectangular HDRI sky (`.hdr`) from Poly Haven
 * and caches it locally under `<cacheDir>/hdris/<assetId>/`.
 */
export async function fetchHdriAsset(
  assetId,
  cacheDir,
  resolution = '2k',
  { offline = false, fallbackCacheDirs = [] } = {},
) {
  const resOrder = resolution === '4k' ? ['4k', '2k', '1k'] : resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const candidateDirs = [cacheDir, ...fallbackCacheDirs.filter((d) => d && d !== cacheDir)];
  let lastErr = null;

  for (const dir of candidateDirs) {
    const assetDir = path.join(dir, 'hdris', assetId);
    try {
      const hit = await tryVerifyHdriDir(assetDir, assetId, resolution, { offline });
      return { ...hit.manifest, cachePath: hit.assetDir };
    } catch (err) {
      if (!lastErr) lastErr = err;
    }
  }

  if (offline) {
    throw new Error(
      `Offline mode: HDRI "${assetId}" (${resolution}) missing or invalid in ${path.join(cacheDir, 'hdris', assetId)}: ${lastErr?.message || 'not cached'}. Run "sculta-lookdev fetch <recipe> --res ${resolution}" first.`,
    );
  }

  const assetDir = path.join(cacheDir, 'hdris', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');
  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`);
  const hdr = pickUrl(filesJson, ['hdri'], resOrder, ['hdr']);
  if (!hdr) throw new Error(`Poly Haven HDRI "${assetId}" missing .hdr file`);

  const filename = `${assetId}_${hdr.res}.hdr`;
  const dl = await downloadVerified(hdr.url, path.join(assetDir, filename));
  const out = { id: assetId, resolution: hdr.res, license: 'CC0', source: `https://polyhaven.com/a/${assetId}`, file: filename, sha256: dl.sha256 };
  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(out, null, 2));
  return { ...out, cachePath: assetDir };
}

/** Strips local cache paths to produce the clean portable `resolved-assets.json` payload. */
export function toPortableAssetIndex(resolved) {
  return {
    textures: resolved?.textures || {},
    hdris: resolved?.hdris || {},
  };
}

/**
 * Resolves and caches (or strictly validates in offline mode) every Poly Haven
 * texture & HDRI referenced by a LookDev recipe.
 */
export async function resolveRecipeAssets(
  recipe,
  cacheDir,
  onProgress = () => {},
  { offline = false, fallbackCacheDirs = [] } = {},
) {
  const textureIds = new Map();
  for (const [, matSpec] of Object.entries(recipe.materials || {})) {
    if (matSpec?.polyhaven) {
      const res = matSpec.resolution || recipe.defaultTextureResolution || DEFAULT_RECIPE_RESOLUTION;
      textureIds.set(matSpec.polyhaven, res);
    }
  }

  const hdriIds = new Map();
  for (const [, envSpec] of Object.entries(recipe.environments || {})) {
    if (envSpec?.polyhaven) {
      const res = envSpec.resolution || recipe.defaultHdriResolution || DEFAULT_RECIPE_RESOLUTION;
      hdriIds.set(envSpec.polyhaven, res);
    }
  }

  const resolved = { textures: {}, hdris: {} };
  const sources = { textures: {}, hdris: {} };

  const texEntries = [...textureIds.entries()];
  for (let i = 0; i < texEntries.length; i++) {
    const [id, res] = texEntries[i];
    onProgress(`texture ${i + 1}/${texEntries.length}: ${id} (${res})${offline ? ' [offline check]' : ''}`);
    const { cachePath, ...meta } = await fetchTextureAsset(id, cacheDir, res, { offline, fallbackCacheDirs });
    resolved.textures[id] = meta;
    sources.textures[id] = cachePath;
  }

  const hdriEntries = [...hdriIds.entries()];
  for (let i = 0; i < hdriEntries.length; i++) {
    const [id, res] = hdriEntries[i];
    onProgress(`hdri ${i + 1}/${hdriEntries.length}: ${id} (${res})${offline ? ' [offline check]' : ''}`);
    const { cachePath, ...meta } = await fetchHdriAsset(id, cacheDir, res, { offline, fallbackCacheDirs });
    resolved.hdris[id] = meta;
    sources.hdris[id] = cachePath;
  }

  if (!offline) {
    await fs.mkdir(cacheDir, { recursive: true });
    const indexPath = path.join(cacheDir, 'resolved-assets.json');
    await fs.writeFile(indexPath, JSON.stringify(resolved, null, 2));
  }
  return { ...resolved, sources };
}
