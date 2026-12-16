import fs from 'node:fs/promises';
import path from 'node:path';

const API_BASE = 'https://api.polyhaven.com';
const USER_AGENT = 'sculta-lookdev/0.1.0 (https://github.com/wrong-nebula/sculta)';

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Poly Haven API ${res.status} for ${url}`);
  return res.json();
}

async function downloadIfMissing(url, destPath) {
  try {
    const st = await fs.stat(destPath);
    if (st.size > 0) return { path: destPath, cached: true, bytes: st.size };
  } catch {
    // file does not exist yet
  }
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`Download ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(destPath, buf);
  return { path: destPath, cached: false, bytes: buf.length };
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
 * Fetches CC0 PBR texture maps (Diffuse, Normal GL, Roughness) from Poly Haven
 * and caches them locally under `<cacheDir>/textures/<assetId>/`.
 */
export async function fetchTextureAsset(assetId, cacheDir, resolution = '1k') {
  const resOrder = resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const assetDir = path.join(cacheDir, 'textures', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');

  try {
    const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (existing.resolution === resolution && existing.files?.diffuse) {
      await fs.stat(path.join(assetDir, existing.files.diffuse));
      return existing;
    }
  } catch {
    // fetch fresh
  }

  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`);
  const diff = pickUrl(filesJson, ['Diffuse', 'diffuse', 'albedo'], resOrder, ['jpg', 'png']);
  const norm = pickUrl(filesJson, ['nor_gl', 'Normal'], resOrder, ['jpg', 'png']);
  const rough = pickUrl(filesJson, ['Rough', 'roughness'], resOrder, ['jpg', 'png']);

  if (!diff) throw new Error(`Poly Haven texture "${assetId}" missing Diffuse map`);

  const out = { id: assetId, resolution, license: 'CC0', source: `https://polyhaven.com/a/${assetId}`, files: {} };

  const tasks = [
    ['diffuse', diff],
    ['normal', norm],
    ['roughness', rough],
  ].filter(([, info]) => Boolean(info));

  await Promise.all(
    tasks.map(async ([slot, info]) => {
      const filename = `${slot}.${info.ext}`;
      await downloadIfMissing(info.url, path.join(assetDir, filename));
      out.files[slot] = filename;
    }),
  );

  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(out, null, 2));
  return out;
}

/**
 * Fetches a CC0 equirectangular HDRI sky (`.hdr`) from Poly Haven
 * and caches it locally under `<cacheDir>/hdris/<assetId>/`.
 */
export async function fetchHdriAsset(assetId, cacheDir, resolution = '2k') {
  const resOrder = resolution === '4k' ? ['4k', '2k', '1k'] : resolution === '2k' ? ['2k', '1k'] : ['1k', '2k'];
  const assetDir = path.join(cacheDir, 'hdris', assetId);
  const manifestPath = path.join(assetDir, 'manifest.json');

  try {
    const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (existing.resolution === resolution && existing.file) {
      await fs.stat(path.join(assetDir, existing.file));
      return existing;
    }
  } catch {
    // fetch fresh
  }

  const filesJson = await fetchJson(`${API_BASE}/files/${assetId}`);
  const hdr = pickUrl(filesJson, ['hdri'], resOrder, ['hdr']);
  if (!hdr) throw new Error(`Poly Haven HDRI "${assetId}" missing .hdr file`);

  const filename = `${assetId}_${hdr.res}.hdr`;
  await downloadIfMissing(hdr.url, path.join(assetDir, filename));
  const out = { id: assetId, resolution: hdr.res, license: 'CC0', source: `https://polyhaven.com/a/${assetId}`, file: filename };
  await fs.mkdir(assetDir, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(out, null, 2));
  return out;
}

/**
 * Resolves and caches every Poly Haven texture & HDRI referenced by a LookDev recipe.
 */
export async function resolveRecipeAssets(recipe, cacheDir, onProgress = () => {}) {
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
    onProgress(`texture ${i + 1}/${texEntries.length}: ${id} (${res})`);
    resolved.textures[id] = await fetchTextureAsset(id, cacheDir, res);
  }

  const hdriEntries = [...hdriIds.entries()];
  for (let i = 0; i < hdriEntries.length; i++) {
    const [id, res] = hdriEntries[i];
    onProgress(`hdri ${i + 1}/${hdriEntries.length}: ${id} (${res})`);
    resolved.hdris[id] = await fetchHdriAsset(id, cacheDir, res);
  }

  await fs.mkdir(cacheDir, { recursive: true });
  const indexPath = path.join(cacheDir, 'resolved-assets.json');
  await fs.writeFile(indexPath, JSON.stringify(resolved, null, 2));
  return resolved;
}
