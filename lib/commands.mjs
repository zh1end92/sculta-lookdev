import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRecipeAssets, applyResolutionOverride } from './polyhaven.mjs';
import { fetchOidnWeights } from './oidn.mjs';
import { buildStaticBundle } from './builder.mjs';
import { inspectGlbFile } from './glb-inspect.mjs';
import { generateRecipeFromGlb } from './material-presets.mjs';
import { validateRecipe } from './recipe-validate.mjs';
import {
  getEffectiveResolution,
  getAssetCacheDir,
  getAssetCacheUrl,
  getOidnCacheDir,
  getOidnBaseUrl,
  getOidnProfileForRecipe,
} from './cache-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const CACHE_DIR = getOidnCacheDir(PKG_ROOT);

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
  '.tza': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
};

/** Returns true iff `childPath` is equal to or nested strictly inside `parentDir` (cross-drive safe on Windows). */
export function isInsideDir(parentDir, childPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Converts an absolute filesystem path into a POSIX URL path served by the local studio server.
 * Explicitly rejects paths outside `workspaceRoot` (including cross-drive Windows paths).
 */
export function toWorkspaceUrlPath(workspaceRoot, absFilePath, { allowPkgFallback = false } = {}) {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedFile = path.resolve(absFilePath);

  if (isInsideDir(resolvedRoot, resolvedFile)) {
    const rel = path.relative(resolvedRoot, resolvedFile).replace(/\\/g, '/');
    return '/' + rel;
  }
  if (allowPkgFallback && isInsideDir(PKG_ROOT, resolvedFile)) {
    const rel = path.relative(PKG_ROOT, resolvedFile).replace(/\\/g, '/');
    return '/sculta-lookdev/' + rel;
  }
  throw new Error(
    `Path "${resolvedFile}" is outside workspace root "${resolvedRoot}" (or on a different drive). Pass --root pointing to a directory containing the file.`,
  );
}

/**
 * Canonical resolution-scoped cache directory used consistently by `fetch`, `validate`, and `build`.
 * - default / `2k` -> `<pkgRoot>/cache`
 * - `1k` -> `<pkgRoot>/cache-1k`
 */
export function resolveCacheDir(pkgRoot, resolution) {
  return getAssetCacheDir(pkgRoot, resolution);
}

export function findBrowserExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          process.env.SCULTA_BROWSER,
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            process.env.SCULTA_BROWSER,
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            process.env.SCULTA_BROWSER,
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('No Chromium/Edge/Chrome browser found for WebGPU headless rendering. Set SCULTA_BROWSER env var.');
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { child.kill('SIGTERM'); } catch {}
  }
}

export function createStaticServer({ workspaceRoot, defaultRedirect, onSave, onError, onLog }) {
  const resolvedRoot = path.resolve(workspaceRoot);
  return http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(urlObj.pathname);

    if (p === '/' && defaultRedirect) {
      res.writeHead(302, { Location: defaultRedirect });
      res.end();
      return;
    }

    if (req.method === 'POST' && p === '/__log' && onLog) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        onLog(urlObj.searchParams.get('id'), Buffer.concat(chunks).toString('utf8'));
      });
      return;
    }

    if (req.method === 'POST' && p === '/__save' && onSave) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        onSave(urlObj.searchParams.get('id'), buf);
      });
      return;
    }

    if (req.method === 'POST' && p === '/__error' && onError) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        onError(urlObj.searchParams.get('id'), Buffer.concat(chunks).toString('utf8'));
      });
      return;
    }

    let file;
    if (p.startsWith('/sculta-lookdev/')) {
      const rel = p.slice('/sculta-lookdev/'.length);
      file = path.resolve(PKG_ROOT, rel.replace(/^[/\\]+/, ''));
      if (!isInsideDir(PKG_ROOT, file)) { res.writeHead(403).end('forbidden'); return; }
    } else {
      file = path.resolve(resolvedRoot, p.replace(/^[/\\]+/, ''));
      if (!isInsideDir(resolvedRoot, file)) { res.writeHead(403).end('forbidden'); return; }
    }

    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404).end(`not found: ${p}`);
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    });
  });
}

export async function runInit({ modelPath, outPath, root, source = 'polyhaven', resolution = '2k', name } = {}) {
  const absModel = path.resolve(modelPath);
  let workspaceRoot;
  if (root) {
    workspaceRoot = path.resolve(root);
  } else if (isInsideDir(PKG_ROOT, absModel)) {
    workspaceRoot = PKG_ROOT;
  } else if (isInsideDir(process.cwd(), absModel)) {
    workspaceRoot = process.cwd();
  } else {
    workspaceRoot = path.dirname(absModel);
  }

  const inspection = await inspectGlbFile(absModel);
  const relModel = toWorkspaceUrlPath(workspaceRoot, absModel);

  const baseName = path.basename(absModel, path.extname(absModel));
  const targetOut = path.resolve(
    outPath || path.join(PKG_ROOT, 'recipes', `${baseName}.${source === 'procedural' ? 'procedural' : 'lookdev'}.json`),
  );

  const { recipe, matched, unmatched } = generateRecipeFromGlb(inspection, {
    modelUrl: relModel,
    name: name || baseName,
    source,
    resolution,
  });

  await fsp.mkdir(path.dirname(targetOut), { recursive: true });
  await fsp.writeFile(targetOut, JSON.stringify(recipe, null, 2) + '\n', 'utf8');

  return {
    ok: true,
    recipePath: targetOut,
    workspaceRoot,
    model: absModel,
    source,
    bbox: inspection.bbox,
    totalTriangles: inspection.totalTriangles,
    hasAnyUV: inspection.hasAnyUV,
    uvMode: recipe.uvMode,
    matched,
    unmatched,
  };
}

export async function runValidate({ recipePath, root, resolution, offline = false } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || PKG_ROOT);
  const rawRecipe = JSON.parse(await fsp.readFile(absRecipe, 'utf8'));
  const effectiveRes = getEffectiveResolution(rawRecipe, resolution);
  const recipe = resolution ? applyResolutionOverride(rawRecipe, effectiveRes) : rawRecipe;

  let glbInspection = null;
  if (recipe.model && !recipe.model.startsWith('http')) {
    const rel = recipe.model.replace(/^\//, '').replace(/^\.\//, '');
    const modelAbs = path.join(workspaceRoot, rel);
    if (fs.existsSync(modelAbs)) {
      glbInspection = await inspectGlbFile(modelAbs);
    }
  }

  const report = validateRecipe(recipe, { workspaceRoot, glbInspection });
  const cacheErrors = [];

  if (offline) {
    const assetCacheDir = getAssetCacheDir(PKG_ROOT, effectiveRes);
    try {
      await resolveRecipeAssets(recipe, assetCacheDir, () => {}, {
        offline: true,
        fallbackCacheDirs: [CACHE_DIR],
      });
    } catch (err) {
      cacheErrors.push(err.message);
    }
    if (recipe.render?.denoise !== false) {
      const oidnProfile = getOidnProfileForRecipe(recipe);
      try {
        await fetchOidnWeights(getOidnCacheDir(PKG_ROOT), oidnProfile, { offline: true });
      } catch (err) {
        cacheErrors.push(err.message);
      }
    }
  }

  return {
    ok: report.valid && cacheErrors.length === 0,
    recipePath: absRecipe,
    workspaceRoot,
    resolution: effectiveRes,
    ...report,
    cacheErrors,
    modelSummary: glbInspection
      ? {
          triangles: glbInspection.totalTriangles,
          materials: glbInspection.materials.length,
          hasAnyUV: glbInspection.hasAnyUV,
          size: glbInspection.bbox.size,
        }
      : null,
  };
}

export async function runFetch({ recipePath, resolution, offline = false, onProgress = () => {} } = {}) {
  const abs = path.resolve(recipePath);
  const rawRecipe = JSON.parse(await fsp.readFile(abs, 'utf8'));
  const effectiveRes = getEffectiveResolution(rawRecipe, resolution);
  const recipe = resolution ? applyResolutionOverride(rawRecipe, effectiveRes) : rawRecipe;
  const assetCacheDir = getAssetCacheDir(PKG_ROOT, effectiveRes);
  const oidnProfile = getOidnProfileForRecipe(recipe);

  const res = await resolveRecipeAssets(recipe, assetCacheDir, onProgress, {
    offline,
    fallbackCacheDirs: offline ? [CACHE_DIR] : [],
  });
  const oidn = await fetchOidnWeights(getOidnCacheDir(PKG_ROOT), oidnProfile, { offline });
  return {
    ok: true,
    recipePath: abs,
    resolution: effectiveRes,
    offline,
    cacheDir: assetCacheDir,
    textures: Object.keys(res.textures),
    hdris: Object.keys(res.hdris),
    oidn: { profile: oidn.profile, file: oidn.file, bytes: oidn.bytes, sha256: oidn.sha256, cached: oidn.cached, verified: oidn.verified },
  };
}

export async function runServe({ recipePath, root, port = 8788, resolution } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || PKG_ROOT);
  const rawRecipe = JSON.parse(await fsp.readFile(absRecipe, 'utf8'));
  const effectiveRes = getEffectiveResolution(rawRecipe, resolution);
  const relRecipe = toWorkspaceUrlPath(workspaceRoot, absRecipe, { allowPkgFallback: true });
  const params = new URLSearchParams({
    recipe: relRecipe,
    cacheBase: getAssetCacheUrl(effectiveRes),
    oidnBase: getOidnBaseUrl(),
  });
  const studioUrl = `/sculta-lookdev/studio/index.html?${params.toString()}`;

  const server = createStaticServer({ workspaceRoot, defaultRedirect: studioUrl });
  await new Promise((res) => server.listen(Number(port), '127.0.0.1', res));
  return { server, url: `http://127.0.0.1:${port}/`, studioUrl, workspaceRoot, resolution: effectiveRes };
}

export async function runRender({
  recipePath,
  root,
  outPath,
  width = 1280,
  height = 900,
  samples = 24,
  envKey = '',
  camKey = '',
  mode = 'pbr',
  denoise = true,
  resolution,
  timeoutSec = 180,
  onLog = () => {},
} = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || PKG_ROOT);
  const rawRecipe = JSON.parse(await fsp.readFile(absRecipe, 'utf8'));
  const effectiveRes = getEffectiveResolution(rawRecipe, resolution);
  const relRecipe = toWorkspaceUrlPath(workspaceRoot, absRecipe, { allowPkgFallback: true });
  const targetOut = path.resolve(outPath || path.join(workspaceRoot, 'dist', 'lookdev_photo.png'));

  const browserExe = findBrowserExecutable();
  const saveId = `job_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;

  let settled = false;
  let finishResolve, finishReject;
  const donePromise = new Promise((res, rej) => {
    finishResolve = (v) => { if (!settled) { settled = true; res(v); } };
    finishReject = (e) => { if (!settled) { settled = true; rej(e); } };
  });

  const warnings = [];
  const server = createStaticServer({
    workspaceRoot,
    onLog: (id, msg) => {
      if (id !== saveId) return;
      if (msg.startsWith('warning:')) warnings.push(msg.slice('warning:'.length).trim());
      onLog(msg);
    },
    onSave: async (id, buf) => {
      if (id !== saveId) return;
      try {
        await fsp.mkdir(path.dirname(targetOut), { recursive: true });
        await fsp.writeFile(targetOut, buf);
        finishResolve(buf.length);
      } catch (err) {
        finishReject(err);
      }
    },
    onError: (id, msg) => {
      if (id !== saveId) return;
      finishReject(new Error(`Browser render error:\n${msg}`));
    },
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  const params = new URLSearchParams({
    recipe: relRecipe,
    cacheBase: getAssetCacheUrl(effectiveRes),
    oidnBase: getOidnBaseUrl(),
    headless: '1',
    saveId,
    width: String(width),
    height: String(height),
    samples: String(samples),
    mode,
    denoise: denoise ? '1' : '0',
  });
  if (envKey) params.set('env', envKey);
  if (camKey) params.set('camera', camKey);

  const url = `http://127.0.0.1:${port}/sculta-lookdev/studio/index.html?${params.toString()}`;
  const t0 = Date.now();
  const tmpProfile = path.join(os.tmpdir(), `sculta-lookdev-${saveId}`);

  const args = [
    '--headless=new',
    `--window-size=${width},${height}`,
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--disable-extensions',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${tmpProfile}`,
    url,
  ];

  const child = spawn(browserExe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
  child.on('error', (err) => {
    finishReject(new Error(`Failed to launch headless browser (${browserExe}): ${err.message}`));
  });
  child.on('exit', (code, signal) => {
    if (!settled) {
      finishReject(
        new Error(
          `Headless browser exited prematurely (code=${code}, signal=${signal}) before render completed.\nStderr:\n${stderrTail}`,
        ),
      );
    }
  });

  const timer = setTimeout(() => {
    finishReject(new Error(`Timed out after ${timeoutSec}s waiting for WebGPU path trace.\nBrowser stderr:\n${stderrTail}`));
  }, timeoutSec * 1000);

  try {
    const bytes = await donePromise;
    clearTimeout(timer);
    const durationSec = Number(((Date.now() - t0) / 1000).toFixed(2));
    return {
      ok: true,
      outPath: targetOut,
      bytes,
      durationSec,
      width,
      height,
      samples,
      camera: camKey || 'default',
      env: envKey || 'default',
      mode,
      denoise,
      warnings,
    };
  } finally {
    clearTimeout(timer);
    killProcessTree(child);
    server.close();
    try {
      await fsp.rm(tmpProfile, { recursive: true, force: true });
    } catch {
      setTimeout(() => { try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {} }, 500);
    }
  }
}

export async function runBuild({ recipePath, root, outDir, resolution = '1k', fallbackFiles = [], offline = false, onProgress = () => {} } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || PKG_ROOT);
  const targetOut = path.resolve(outDir || path.join(workspaceRoot, 'deploy', 'sculta-lookdev-site'));

  const stats = await buildStaticBundle({
    pkgRoot: PKG_ROOT,
    workspaceRoot,
    recipePath: absRecipe,
    outDir: targetOut,
    resolution,
    fallbackFiles,
    offline,
    onProgress,
  });

  return { ok: true, ...stats };
}
