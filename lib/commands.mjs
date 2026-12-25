import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRecipeAssets } from './polyhaven.mjs';
import { fetchOidnWeights } from './oidn.mjs';
import { buildStaticBundle } from './builder.mjs';
import { inspectGlbFile } from './glb-inspect.mjs';
import { generateRecipeFromGlb, validateRecipe } from './material-presets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
export const CACHE_DIR = path.join(PKG_ROOT, 'cache');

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
      file = path.join(PKG_ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(PKG_ROOT)) { res.writeHead(403).end('forbidden'); return; }
    } else {
      file = path.join(workspaceRoot, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(workspaceRoot)) { res.writeHead(403).end('forbidden'); return; }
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
  const workspaceRoot = path.resolve(root || path.resolve(PKG_ROOT, '..'));
  const inspection = await inspectGlbFile(absModel);
  const relModel = '/' + path.relative(workspaceRoot, absModel).replace(/\\/g, '/');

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

export async function runValidate({ recipePath, root, offline = false } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || path.resolve(PKG_ROOT, '..'));
  const recipe = JSON.parse(await fsp.readFile(absRecipe, 'utf8'));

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
    try {
      await resolveRecipeAssets(recipe, CACHE_DIR, () => {}, { offline: true });
    } catch (err) {
      cacheErrors.push(err.message);
    }
    if (recipe.render?.denoise !== false) {
      try {
        await fetchOidnWeights(CACHE_DIR, 'balanced', { offline: true });
      } catch (err) {
        cacheErrors.push(err.message);
      }
    }
  }

  return {
    ok: report.valid && cacheErrors.length === 0,
    recipePath: absRecipe,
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

export async function runFetch({ recipePath, offline = false, onProgress = () => {} } = {}) {
  const abs = path.resolve(recipePath);
  const recipe = JSON.parse(await fsp.readFile(abs, 'utf8'));
  const res = await resolveRecipeAssets(recipe, CACHE_DIR, onProgress, { offline });
  const oidn = await fetchOidnWeights(CACHE_DIR, 'balanced', { offline });
  return {
    ok: true,
    recipePath: abs,
    offline,
    cacheDir: CACHE_DIR,
    textures: Object.keys(res.textures),
    hdris: Object.keys(res.hdris),
    oidn: { file: oidn.file, bytes: oidn.bytes, sha256: oidn.sha256, cached: oidn.cached, verified: oidn.verified },
  };
}

export async function runServe({ recipePath, root, port = 8788 } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || path.resolve(PKG_ROOT, '..'));
  const relRecipe = '/' + path.relative(workspaceRoot, absRecipe).replace(/\\/g, '/');
  const studioUrl = `/sculta-lookdev/studio/index.html?recipe=${encodeURIComponent(relRecipe)}`;

  const server = createStaticServer({ workspaceRoot, defaultRedirect: studioUrl });
  await new Promise((res) => server.listen(Number(port), '127.0.0.1', res));
  return { server, url: `http://127.0.0.1:${port}/`, studioUrl };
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
  timeoutSec = 180,
  onLog = () => {},
} = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || path.resolve(PKG_ROOT, '..'));
  const relRecipe = '/' + path.relative(workspaceRoot, absRecipe).replace(/\\/g, '/');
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
      // On Windows, a locked file may clear slightly after taskkill
      setTimeout(() => { try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {} }, 500);
    }
  }
}

export async function runBuild({ recipePath, root, outDir, resolution = '1k', fallbackFiles = [], offline = false, onProgress = () => {} } = {}) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(root || path.resolve(PKG_ROOT, '..'));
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
