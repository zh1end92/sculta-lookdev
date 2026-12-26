import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PKG_ROOT, isInsideDir } from './workspace-paths.mjs';
import { CACHE_URL_PREFIX, getCacheRoot } from '../core/cache.mjs';

const pkgRequire = createRequire(import.meta.url);
const ALLOWED_BROWSER_DEPS = new Set(['three', 'three-gpu-pathtracer', 'three-mesh-bvh', 'oidn-webgpu']);
const depDirCache = new Map();

function findPackageDirFromEntry(entryPath, expectedPkgName) {
  let dir = path.dirname(entryPath);
  for (;;) {
    const pkgJson = path.join(dir, 'package.json');
    if (fs.existsSync(pkgJson)) {
      try {
        const meta = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
        if (meta.name === expectedPkgName) return dir;
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolves an allowlisted browser dependency directory so `/sculta-lookdev/node_modules/<pkg>/...`
 * works identically in local clones, hoisted `npm install` consumer projects, global installs, and pnpm.
 */
function resolveBrowserDepDir(pkgName) {
  if (!ALLOWED_BROWSER_DEPS.has(pkgName)) return null;
  if (depDirCache.has(pkgName)) return depDirCache.get(pkgName);

  // 1. Walk ancestor node_modules starting at PKG_ROOT (works even when package.json is not exported)
  let dir = PKG_ROOT;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', pkgName);
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      depDirCache.set(pkgName, candidate);
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 2. Fallback via Node module resolution (handles pnpm / custom module stores)
  try {
    const resolved = pkgRequire.resolve(pkgName);
    const pkgDir = findPackageDirFromEntry(resolved, pkgName);
    if (pkgDir) {
      depDirCache.set(pkgName, pkgDir);
      return pkgDir;
    }
  } catch {}

  depDirCache.set(pkgName, null);
  return null;
}

function hasDotDotSegment(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return true;
  }
  return /(^|[/\\])\.\.([/\\]|$)/.test(rawPathname) || /(^|[/\\])\.\.([/\\]|$)/.test(decoded);
}

export const MIME = Object.freeze({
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
});

/**
 * Creates the local static + `/__session` + headless IPC HTTP server for `serve` and `render`.
 * Static paths under `/sculta-lookdev/` are strictly confined to `PKG_ROOT`;
 * all other paths are strictly confined to `workspaceRoot`.
 */
export function createStudioServer({
  workspaceRoot,
  defaultRedirect = null,
  getSession = null,
  onSave = null,
  onDone = null,
  onError = null,
  onLog = null,
}) {
  const resolvedRoot = path.resolve(workspaceRoot);

  return http.createServer((req, res) => {
    const rawPathname = (req.url || '/').split('?')[0];
    if (hasDotDotSegment(rawPathname)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    const urlObj = new URL(req.url, 'http://127.0.0.1');
    let p;
    try {
      p = decodeURIComponent(urlObj.pathname);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    if (/(^|[/\\])\.\.([/\\]|$)/.test(p)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    if (p === '/' && defaultRedirect) {
      res.writeHead(302, { Location: defaultRedirect });
      res.end();
      return;
    }

    if (req.method === 'GET' && p === '/__session' && getSession) {
      const payload = getSession(urlObj.searchParams.get('id'));
      if (!payload) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Unknown session' }));
        return;
      }
      const body = JSON.stringify(payload);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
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
        const shot = urlObj.searchParams.get('shot') || null;
        Promise.resolve(onSave(urlObj.searchParams.get('id'), buf, shot))
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
          })
          .catch((err) => {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(err?.message || 'save failed');
          });
      });
      return;
    }

    if (req.method === 'POST' && p === '/__done' && onDone) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        Promise.resolve(onDone(urlObj.searchParams.get('id')))
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
          })
          .catch((err) => {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(err?.message || 'done failed');
          });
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
    if (p.startsWith('/sculta-lookdev/node_modules/')) {
      const rest = p.slice('/sculta-lookdev/node_modules/'.length).replace(/^[/\\]+/, '');
      const slash = rest.indexOf('/');
      const pkgName = slash >= 0 ? rest.slice(0, slash) : rest;
      const subPath = slash >= 0 ? rest.slice(slash + 1) : '';
      const depDir = resolveBrowserDepDir(pkgName);
      if (!depDir || !subPath) {
        res.writeHead(403).end('forbidden');
        return;
      }
      file = path.resolve(depDir, subPath);
      if (!isInsideDir(depDir, file)) {
        res.writeHead(403).end('forbidden');
        return;
      }
    } else if (p.startsWith(`${CACHE_URL_PREFIX}/`)) {
      const rel = p.slice(`${CACHE_URL_PREFIX}/`.length);
      const cacheRoot = getCacheRoot(PKG_ROOT);
      file = path.resolve(cacheRoot, rel.replace(/^[/\\]+/, ''));
      if (!isInsideDir(cacheRoot, file)) {
        res.writeHead(403).end('forbidden');
        return;
      }
    } else if (p.startsWith('/sculta-lookdev/')) {
      const rel = p.slice('/sculta-lookdev/'.length);
      file = path.resolve(PKG_ROOT, rel.replace(/^[/\\]+/, ''));
      if (!isInsideDir(PKG_ROOT, file)) {
        res.writeHead(403).end('forbidden');
        return;
      }
    } else {
      file = path.resolve(resolvedRoot, p.replace(/^[/\\]+/, ''));
      if (!isInsideDir(resolvedRoot, file)) {
        res.writeHead(403).end('forbidden');
        return;
      }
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
