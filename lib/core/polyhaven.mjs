import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './hash.mjs';
import {
  DEFAULT_RESOLUTION,
  normalizeResolution,
  getPolyhavenAssetDir,
  getPolyhavenAssetUrl,
} from './cache.mjs';
import { ERROR_CODES, WARNING_CODES, LookdevError, makeWarning } from './errors.mjs';

const API_BASE = 'https://api.polyhaven.com';
const USER_AGENT = 'sculta-lookdev/1.1.0 (https://github.com/zh1end92/sculta-lookdev)';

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
 * Deterministic fallback order preferring highest available quality <= target:
 *   4k -> 4k, 2k, 1k
 *   2k -> 2k, 1k
 *   1k -> 1k, 2k
 */
export function buildResolutionOrder(targetRes) {
  const res = normalizeResolution(targetRes);
  if (res === '4k') return ['4k', '2k', '1k'];
  if (res === '2k') return ['2k', '1k'];
  return ['1k', '2k'];
}

function pickUrl(filesJson, mapKeys, resOrder, extOrder) {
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

async function verifyCachedFile(filePath, expectedSha256) {
  let buf;
  try {
    buf = await fs.readFile(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new LookdevError(ERROR_CODES.CACHE_MISSING, `Cached file missing: ${filePath}`);
    }
    throw err;
  }
  const ext = path.extname(filePath);
  if (!verifyMagicBytes(buf, ext)) {
    throw new LookdevError(ERROR_CODES.CACHE_CORRUPT, `Invalid ${ext || 'binary'} header: ${filePath}`);
  }
  if (!expectedSha256 || typeof expectedSha256 !== 'string') {
    throw new LookdevError(ERROR_CODES.CACHE_CORRUPT, `Missing sha256 checksum for cached file: ${filePath}`);
  }
  const actualHash = sha256Hex(buf);
  if (actualHash !== expectedSha256) {
    throw new LookdevError(
      ERROR_CODES.CACHE_CORRUPT,
      `SHA-256 mismatch for ${filePath} (expected ${expectedSha256}, got ${actualHash}).`,
    );
  }
  return { bytes: buf.length, sha256: actualHash };
}

async function fetchJson(url, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch (err) {
    throw new LookdevError(
      ERROR_CODES.ASSET_FETCH_FAILED,
      `Poly Haven API request failed for ${url}: ${err?.message || err}`,
      { hint: 'Check network connectivity and retry, or use --source procedural / --offline.' },
    );
  }
  if (!res.ok) {
    throw new LookdevError(
      ERROR_CODES.ASSET_FETCH_FAILED,
      `Poly Haven API HTTP ${res.status} for ${url}`,
      {
        hint:
          res.status === 404
            ? 'Verify the Poly Haven asset ID at https://polyhaven.com/textures or https://polyhaven.com/hdris.'
            : 'Check network connectivity or retry later.',
      },
    );
  }
  return res.json();
}

async function downloadVerified(url, destPath, fetchImpl) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  let res;
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch (err) {
    throw new LookdevError(
      ERROR_CODES.ASSET_FETCH_FAILED,
      `Asset download failed for ${url}: ${err?.message || err}`,
      { hint: 'Check network connectivity and retry.' },
    );
  }
  if (!res.ok) {
    throw new LookdevError(
      ERROR_CODES.ASSET_FETCH_FAILED,
      `Download HTTP ${res.status} for ${url}`,
      { hint: 'Verify the asset URL / Poly Haven asset ID or retry later.' },
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = path.extname(destPath);
  if (!verifyMagicBytes(buf, ext)) {
    throw new LookdevError(
      ERROR_CODES.CACHE_CORRUPT,
      `Downloaded payload failed ${ext} magic-byte check: ${url}`,
      { hint: 'Retry the download or verify the upstream Poly Haven asset.' },
    );
  }
  const sha256 = sha256Hex(buf);
  await fs.writeFile(destPath, buf);
  return { path: destPath, bytes: buf.length, sha256 };
}

function buildTextureResult(assetId, res, manifest) {
  const urls = {};
  for (const [slot, fname] of Object.entries(manifest.files)) {
    urls[slot] = getPolyhavenAssetUrl('textures', assetId, res, fname);
  }
  const sourceResolution = manifest.sourceResolution || res;
  return {
    id: assetId,
    resolution: res,
    sourceResolution,
    downgraded: sourceResolution !== res,
    files: manifest.files,
    urls,
    sha256: manifest.sha256,
  };
}

function buildHdriResult(assetId, res, manifest) {
  const sourceResolution = manifest.sourceResolution || res;
  return {
    id: assetId,
    resolution: res,
    sourceResolution,
    downgraded: sourceResolution !== res,
    file: manifest.file,
    url: getPolyhavenAssetUrl('hdris', assetId, res, manifest.file),
    sha256: manifest.sha256,
  };
}

async function readManifestStrict(manifestPath) {
  let raw;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new LookdevError(ERROR_CODES.CACHE_MISSING, `Cache manifest missing: ${manifestPath}`);
    }
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new LookdevError(ERROR_CODES.CACHE_CORRUPT, `Corrupt cache manifest JSON (${manifestPath}): ${err.message}`);
  }
}

async function verifyTextureCache(assetDir, assetId, res) {
  const manifest = await readManifestStrict(path.join(assetDir, 'manifest.json'));
  if (manifest.resolution !== res || !manifest.files?.diffuse || !manifest.sha256 || typeof manifest.sha256 !== 'object') {
    throw new LookdevError(
      ERROR_CODES.CACHE_CORRUPT,
      `Invalid texture cache manifest for "${assetId}" (${res}) at ${assetDir}.`,
    );
  }
  for (const [slot, fname] of Object.entries(manifest.files)) {
    await verifyCachedFile(path.join(assetDir, fname), manifest.sha256[slot]);
  }
  return buildTextureResult(assetId, res, manifest);
}

async function verifyHdriCache(assetDir, assetId, res) {
  const manifest = await readManifestStrict(path.join(assetDir, 'manifest.json'));
  if (manifest.resolution !== res || !manifest.file || !manifest.sha256) {
    throw new LookdevError(
      ERROR_CODES.CACHE_CORRUPT,
      `Invalid HDRI cache manifest for "${assetId}" (${res}) at ${assetDir}.`,
    );
  }
  await verifyCachedFile(path.join(assetDir, manifest.file), manifest.sha256);
  return buildHdriResult(assetId, res, manifest);
}

/**
 * Ensures a Poly Haven CC0 PBR texture set exists under `<pkgRoot>/cache/polyhaven/textures/<id>/<res>/`
 * with verified magic bytes and SHA-256 digests.
 */
export async function ensureTextureAsset(
  pkgRoot,
  assetId,
  resolution = DEFAULT_RESOLUTION,
  { offline = false, fetchImpl = globalThis.fetch } = {},
) {
  const res = normalizeResolution(resolution);
  const assetDir = getPolyhavenAssetDir(pkgRoot, 'textures', assetId, res);

  try {
    return await verifyTextureCache(assetDir, assetId, res);
  } catch (err) {
    if (offline) {
      const code = err instanceof LookdevError ? err.code : ERROR_CODES.CACHE_MISSING;
      throw new LookdevError(
        code,
        `Offline mode: texture "${assetId}" (${res}) missing or invalid (${err.message}).`,
        { hint: `Run without --offline or run: sculta-lookdev fetch <recipe.json> --res ${res}` },
      );
    }
  }

  const resOrder = buildResolutionOrder(res);
  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`, fetchImpl);
  const diff = pickUrl(filesJson, ['Diffuse', 'diffuse', 'albedo'], resOrder, ['jpg', 'png']);
  const norm = pickUrl(filesJson, ['nor_gl', 'Normal'], resOrder, ['jpg', 'png']);
  const rough = pickUrl(filesJson, ['Rough', 'roughness'], resOrder, ['jpg', 'png']);

  if (!diff) {
    throw new LookdevError(
      ERROR_CODES.CACHE_MISSING,
      `Poly Haven texture "${assetId}" has no Diffuse map.`,
      { hint: 'Verify the Poly Haven asset ID at https://polyhaven.com/textures.' },
    );
  }

  const manifest = {
    id: assetId,
    resolution: res,
    sourceResolution: diff.res,
    license: 'CC0',
    source: `https://polyhaven.com/a/${assetId}`,
    files: {},
    sha256: {},
  };

  const tasks = [
    ['diffuse', diff],
    ['normal', norm],
    ['roughness', rough],
  ].filter(([, info]) => Boolean(info));

  await Promise.all(
    tasks.map(async ([slot, info]) => {
      const filename = `${slot}.${info.ext}`;
      const dl = await downloadVerified(info.url, path.join(assetDir, filename), fetchImpl);
      manifest.files[slot] = filename;
      manifest.sha256[slot] = dl.sha256;
    }),
  );

  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(path.join(assetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return buildTextureResult(assetId, res, manifest);
}

/**
 * Ensures a Poly Haven CC0 HDRI sky exists under `<pkgRoot>/cache/polyhaven/hdris/<id>/<res>/`
 * with verified magic bytes and SHA-256 digest.
 */
export async function ensureHdriAsset(
  pkgRoot,
  assetId,
  resolution = DEFAULT_RESOLUTION,
  { offline = false, fetchImpl = globalThis.fetch } = {},
) {
  const res = normalizeResolution(resolution);
  const assetDir = getPolyhavenAssetDir(pkgRoot, 'hdris', assetId, res);

  try {
    return await verifyHdriCache(assetDir, assetId, res);
  } catch (err) {
    if (offline) {
      const code = err instanceof LookdevError ? err.code : ERROR_CODES.CACHE_MISSING;
      throw new LookdevError(
        code,
        `Offline mode: HDRI "${assetId}" (${res}) missing or invalid (${err.message}).`,
        { hint: `Run without --offline or run: sculta-lookdev fetch <recipe.json> --res ${res}` },
      );
    }
  }

  const resOrder = buildResolutionOrder(res);
  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`, fetchImpl);
  const hdr = pickUrl(filesJson, ['hdri'], resOrder, ['hdr']);
  if (!hdr) {
    throw new LookdevError(
      ERROR_CODES.CACHE_MISSING,
      `Poly Haven HDRI "${assetId}" has no .hdr file.`,
      { hint: 'Verify the Poly Haven HDRI ID at https://polyhaven.com/hdris.' },
    );
  }

  const filename = `${assetId}_${hdr.res}.hdr`;
  const dl = await downloadVerified(hdr.url, path.join(assetDir, filename), fetchImpl);
  const manifest = {
    id: assetId,
    resolution: res,
    sourceResolution: hdr.res,
    license: 'CC0',
    source: `https://polyhaven.com/a/${assetId}`,
    file: filename,
    sha256: dl.sha256,
  };
  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(path.join(assetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return buildHdriResult(assetId, res, manifest);
}

/**
 * Resolves and caches (or strictly validates in offline mode) every Poly Haven texture & HDRI
 * referenced by a normalized recipe at the single effective resolution.
 */
export async function resolveRecipeAssets(
  pkgRoot,
  recipe,
  resolution = DEFAULT_RESOLUTION,
  { offline = false, onProgress = () => {}, fetchImpl = globalThis.fetch } = {},
) {
  const res = normalizeResolution(resolution);
  const textureIds = new Set();
  for (const spec of Object.values(recipe.materials || {})) {
    if (spec?.polyhaven) textureIds.add(spec.polyhaven);
  }

  const hdriIds = new Set();
  for (const envSpec of Object.values(recipe.environments || {})) {
    if (envSpec?.polyhaven) hdriIds.add(envSpec.polyhaven);
  }

  const warnings = [];
  const textures = {};
  const texList = [...textureIds];
  for (let i = 0; i < texList.length; i++) {
    const id = texList[i];
    onProgress(`texture ${i + 1}/${texList.length}: ${id} (${res})${offline ? ' [offline]' : ''}`);
    const item = await ensureTextureAsset(pkgRoot, id, res, { offline, fetchImpl });
    textures[id] = item;
    if (item.downgraded) {
      warnings.push(
        makeWarning(
          WARNING_CODES.RESOLUTION_FALLBACK,
          `Poly Haven texture "${id}" does not publish ${res}; fell back to ${item.sourceResolution}.`,
          `Pass --res ${item.sourceResolution} to match the highest available map resolution.`,
        ),
      );
    }
  }

  const hdris = {};
  const hdriList = [...hdriIds];
  for (let i = 0; i < hdriList.length; i++) {
    const id = hdriList[i];
    onProgress(`hdri ${i + 1}/${hdriList.length}: ${id} (${res})${offline ? ' [offline]' : ''}`);
    const item = await ensureHdriAsset(pkgRoot, id, res, { offline, fetchImpl });
    hdris[id] = item;
    if (item.downgraded) {
      warnings.push(
        makeWarning(
          WARNING_CODES.RESOLUTION_FALLBACK,
          `Poly Haven HDRI "${id}" does not publish ${res}; fell back to ${item.sourceResolution}.`,
          `Pass --res ${item.sourceResolution} to match the highest available HDRI resolution.`,
        ),
      );
    }
  }

  return { resolution: res, textures, hdris, warnings };
}
