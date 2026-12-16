#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRecipeAssets } from '../lib/polyhaven.mjs';
import { fetchOidnWeights } from '../lib/oidn.mjs';
import { buildStaticBundle } from '../lib/builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(PKG_ROOT, 'cache');

const MIME = {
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

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function findBrowserExecutable() {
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

function createStaticServer({ workspaceRoot, defaultRedirect, onSave, onError, onLog }) {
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

async function cmdFetch(recipePath) {
  const abs = path.resolve(recipePath);
  const recipe = JSON.parse(await fsp.readFile(abs, 'utf8'));
  console.log(`[sculta-lookdev] Resolving CC0 Poly Haven assets for: ${recipe.name || abs}`);
  const res = await resolveRecipeAssets(recipe, CACHE_DIR, (msg) => console.log(`  - ${msg}`));
  const oidn = await fetchOidnWeights(CACHE_DIR, 'balanced');
  console.log(`  - oidn denoiser weights: ${oidn.file} (${(oidn.bytes / 1024).toFixed(0)} KB${oidn.cached ? ', cached' : ''})`);
  console.log(`[sculta-lookdev] Cached ${Object.keys(res.textures).length} PBR texture sets, ${Object.keys(res.hdris).length} HDRI skies & OIDN weights in ${CACHE_DIR}`);
}

async function cmdServe(recipePath, flags) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(flags.root || path.resolve(PKG_ROOT, '..'));
  const port = Number(flags.port || 8788);
  const relRecipe = '/' + path.relative(workspaceRoot, absRecipe).replace(/\\/g, '/');
  const studioUrl = `/sculta-lookdev/studio/index.html?recipe=${encodeURIComponent(relRecipe)}`;

  const server = createStaticServer({ workspaceRoot, defaultRedirect: studioUrl });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[sculta-lookdev] Studio running at:`);
    console.log(`  http://127.0.0.1:${port}/`);
  });
}

async function cmdRender(recipePath, flags) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(flags.root || path.resolve(PKG_ROOT, '..'));
  const relRecipe = '/' + path.relative(workspaceRoot, absRecipe).replace(/\\/g, '/');
  const outPath = path.resolve(flags.out || path.join(workspaceRoot, 'dist', 'lookdev_photo.png'));
  const width = Number(flags.width || 1280);
  const height = Number(flags.height || 900);
  const samples = Number(flags.samples || 24);
  const envKey = flags.env || '';
  const camKey = flags.camera || '';
  const mode = flags.mode || 'pbr';
  const denoise = flags['no-denoise'] ? false : true;
  const timeoutSec = Number(flags.timeout || 180);

  const browserExe = findBrowserExecutable();
  const saveId = `job_${Date.now()}`;

  let finishResolve, finishReject;
  const donePromise = new Promise((res, rej) => { finishResolve = res; finishReject = rej; });

  const server = createStaticServer({
    workspaceRoot,
    onLog: (id, msg) => {
      if (id === saveId) console.log(`  [gpu] ${msg}`);
    },
    onSave: async (id, buf) => {
      if (id !== saveId) return;
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, buf);
      finishResolve(buf.length);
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
  console.log(`[sculta-lookdev] Rendering ${width}x${height} @ ${samples} spp (camera=${camKey || 'default'}, env=${envKey || 'default'}, mode=${mode}, denoise=${denoise})...`);

  const tmpProfile = path.join(PKG_ROOT, '.tmp-edge-profile');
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

  const child = spawn(browserExe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });

  const timer = setTimeout(() => {
    finishReject(new Error(`Timed out after ${timeoutSec}s waiting for WebGPU path trace.\nBrowser stderr:\n${stderrTail}`));
  }, timeoutSec * 1000);

  try {
    const bytes = await donePromise;
    clearTimeout(timer);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[sculta-lookdev] OK (${secs}s) -> ${outPath} (${(bytes / 1024).toFixed(1)} KB)`);
  } finally {
    clearTimeout(timer);
    try { child.kill('SIGTERM'); } catch {}
    server.close();
    setTimeout(() => { try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {} }, 400);
  }
}

async function cmdBuild(recipePath, flags) {
  const absRecipe = path.resolve(recipePath);
  const workspaceRoot = path.resolve(flags.root || path.resolve(PKG_ROOT, '..'));
  const outDir = path.resolve(flags.out || path.join(workspaceRoot, 'deploy', 'sculta-lookdev-site'));
  const resolution = flags.res || '1k';

  const fallbackFiles = [];
  if (flags.fallback) {
    // format: "Label1=path1,Label2=path2"
    for (const part of String(flags.fallback).split(',')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        fallbackFiles.push({ label: part.slice(0, idx), src: path.resolve(part.slice(idx + 1)) });
      }
    }
  }

  console.log(`[sculta-lookdev] Building static HTML bundle (${resolution}) -> ${outDir}`);
  const stats = await buildStaticBundle({
    pkgRoot: PKG_ROOT,
    workspaceRoot,
    recipePath: absRecipe,
    outDir,
    resolution,
    fallbackFiles,
    onProgress: (m) => console.log(`  ${m}`),
  });
  console.log(
    `[sculta-lookdev] Static site ready: ${stats.outDir} (${stats.fileCount} files, ${(stats.totalBytes / 1024 / 1024).toFixed(2)} MB, ${stats.textureCount} textures, ${stats.hdriCount} HDRIs, ${stats.fallbackCount} fallback photos)`,
  );
}

async function main() {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  const cmd = pos[0];
  const recipePath = pos[1];

  if (!cmd || !recipePath || cmd === '--help' || cmd === '-h') {
    console.log(`sculta-lookdev — AI-native PBR LookDev & WebGPU Path Tracing for Sculta GLB models

Usage:
  sculta-lookdev fetch  <recipe.json>
  sculta-lookdev serve  <recipe.json> [--port 8788] [--root <workspace>]
  sculta-lookdev render <recipe.json> --out <photo.png> [--camera hero] [--env afternoon] [--samples 24] [--width 1280] [--height 900] [--mode pbr|raw] [--no-denoise]
  sculta-lookdev build  <recipe.json> --out <dir> [--res 1k|2k] [--fallback "Label=path,..."]
`);
    process.exit(0);
  }

  if (cmd === 'fetch') await cmdFetch(recipePath);
  else if (cmd === 'serve') await cmdServe(recipePath, flags);
  else if (cmd === 'render') await cmdRender(recipePath, flags);
  else if (cmd === 'build') await cmdBuild(recipePath, flags);
  else throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
