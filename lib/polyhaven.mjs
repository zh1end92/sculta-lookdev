import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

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

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function verifyCachedFile(filePath, expectedSha256 = null) {
  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath);
  if (!verifyMagicBytes(buf, ext)) {
    throw new Error(`Invalid file header for ${filePath}`);
  }
  const actualHash = sha256Hex(buf);
  if (expectedSha256 && actualHash !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${filePath}`);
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

/**
 * Fetches (or verifies offline) CC0 PBR texture maps (Diffuse, Normal GL, Roughness)
 * from Poly Haven and caches them locally under `<cacheDir>/textures/<assetId>/`.
 */
export async function fetchTextureAsset(assetId, cacheDir, resolution = '1k', { offline = false } = {}) {
  const resOrder = resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const assetDir = path.join(cacheDir, 'textures', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');

  try {
    const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (existing.resolution === resolution && existing.files?.diffuse) {
      for (const [slot, fname] of Object.entries(existing.files)) {
        const expected = existing.sha256?.[slot] || null;
        await verifyCachedFile(path.join(assetDir, fname), expected);
      }
      return existing;
    }
  } catch (err) {
    if (offline) {
      throw new Error(`Offline mode: texture "${assetId}" (${resolution}) missing or invalid in ${assetDir}: ${err.message}`);
    }
  }

  if (offline) {
    throw new Error(`Offline mode: texture "${assetId}" (${resolution}) not cached in ${assetDir}`);
  }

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
  return out;
}

/**
 * Fetches (or verifies offline) a CC0 equirectangular HDRI sky (`.hdr`) from Poly Haven
 * and caches it locally under `<cacheDir>/hdris/<assetId>/`.
 */
export async function fetchHdriAsset(assetId, cacheDir, resolution = '2k', { offline = false } = {}) {
  const resOrder = resolution === '4k' ? ['4k', '2k', '1k'] : resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const assetDir = path.join(cacheDir, 'hdris', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');

  try {
    const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (existing.resolution === resolution && existing.file) {
      await verifyCachedFile(path.join(assetDir, existing.file), existing.sha256 || null);
      return existing;
    }
  } catch (err) {
    if (offline) {
      throw new Error(`Offline mode: HDRI "${assetId}" (${resolution}) missing or invalid in ${assetDir}: ${err.message}`);
    }
  }

  if (offline) {
    throw new Error(`Offline mode: HDRI "${assetId}" (${resolution}) not cached in ${assetDir}`);
  }

  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`);
  const hdr = pickUrl(filesJson, ['hdri'], resOrder, ['hdr']);
  if (!hdr) throw new Error(`Poly Haven HDRI "${assetId}" missing .hdr file`);

  const filename = `${assetId}_${hdr.res}.hdr`;
  const dl = await downloadVerified(hdr.url, path.join(assetDir, filename));
  const out = { id: assetId, resolution: hdr.res, license: 'CC0', source: `https://polyhaven.com/a/${assetId}`, file: filename, sha256: dl.sha256 };
  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(out, null, 2));
  return out;
}

/**
 * Resolves and caches (or strictly validates in offline mode) every Poly Haven
 * texture & HDRI referenced by a LookDev recipe.
 */
export async function resolveRecipeAssets(recipe, cacheDir, onProgress = () => {}, { offline = false } = {}) {
  const textureIds = new Map();
  for (const [, matSpec] of Object.entries(recipe.materials || {})) {
    if (matSpec.polyhaven) {
      const res = matSpec.resolution || recipe.defaultTextureResolution || '1k';
      textureIds.set(matSpec.polyhaven, res);
    }
  }

  const hdriIds = new Map();
  for (const [, envSpec] of Object.entries(recipe.environments || {})) {
    if (envSpec.polyhaven) {
      const res = envSpec.resolution || recipe.defaultHdriResolution || '2k';
      hdriIds.set(envSpec.polyhaven, res);
    }
  }

  const resolved = { textures: {}, hdris: {} };

  const texEntries = [...textureIds.entries()];
  for (let i = 0; i < texEntries.length; i++) {
    const [id, res] = texEntries[i];
    onProgress(`texture ${i + 1}/${texEntries.length}: ${id} (${res})${offline ? ' [offline check]' : ''}`);
    resolved.textures[id] = await fetchTextureAsset(id, cacheDir, res, { offline });
  }

  const hdriEntries = [...hdriIds.entries()];
  for (let i = 0; i < hdriEntries.length; i++) {
    const [id, res] = hdriEntries[i];
    onProgress(`hdri ${i + 1}/${hdriEntries.length}: ${id} (${res})${offline ? ' [offline check]' : ''}`);
    resolved.hdris[id] = await fetchHdriAsset(id, cacheDir, res, { offline });
  }

  if (!offline) {
    await fs.mkdir(cacheDir, { recursive: true });
    const indexPath = path.join(cacheDir, 'resolved-assets.json');
    await fs.writeFile(indexPath, JSON.stringify(resolved, null, 2));
  }
  return resolved;
}
