#!/usr/bin/env node
import path from 'node:path';
import { runInit, runValidate, runFetch, runServe, runRender, runBuild } from '../lib/commands.mjs';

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

function printHelp() {
  console.log(`sculta-lookdev — AI-native PBR LookDev & WebGPU Path Tracing for Sculta GLB models

Usage:
  sculta-lookdev init     <model.glb>   [--out <recipe.json>] [--source polyhaven|procedural] [--res 1k|2k] [--root <dir>] [--json]
  sculta-lookdev validate <recipe.json> [--root <dir>] [--res 1k|2k] [--offline] [--json]
  sculta-lookdev fetch    <recipe.json> [--res 1k|2k] [--offline] [--json]
  sculta-lookdev serve    <recipe.json> [--port 8788] [--res 1k|2k] [--root <dir>]
  sculta-lookdev render   <recipe.json> --out <photo.png> [--camera hero] [--env afternoon] [--samples 24] [--width 1280] [--height 900] [--mode pbr|raw] [--no-denoise] [--res 1k|2k] [--root <dir>] [--json]
  sculta-lookdev build    <recipe.json> --out <dir> [--res 1k|2k] [--fallback "Label=path,..."] [--root <dir>] [--offline] [--json]
`);
}

async function main() {
  const { pos, flags } = parseFlags(process.argv.slice(2));
  const cmd = pos[0];
  const target = pos[1];
  const asJson = Boolean(flags.json);

  if (!cmd || !target || cmd === '--help' || cmd === '-h') {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'init') {
    const res = await runInit({
      modelPath: target,
      outPath: flags.out,
      root: flags.root,
      source: flags.source || 'polyhaven',
      resolution: flags.res || '2k',
      name: flags.name,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[sculta-lookdev] Generated recipe -> ${res.recipePath}`);
      console.log(`  model: ${res.model} (${res.totalTriangles} tris, size=[${res.bbox.size.join(', ')}], uvMode=${res.uvMode})`);
      console.log(`  matched (${res.matched.length}): ${res.matched.map((m) => `${m.name}->${m.preset}`).join(', ') || 'none'}`);
      if (res.unmatched.length > 0) {
        console.warn(
          `  WARNING: ${res.unmatched.length} unmatched material(s) not auto-mapped: ${res.unmatched.map((u) => `${u.name} (area=${u.area})`).join(', ')}`,
        );
      }
    }
    return;
  }

  if (cmd === 'validate') {
    const res = await runValidate({
      recipePath: target,
      root: flags.root,
      resolution: flags.res,
      offline: Boolean(flags.offline),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[sculta-lookdev] Validate ${res.recipePath}: ${res.ok ? 'PASS' : 'FAIL'}`);
      if (res.modelSummary) {
        console.log(`  model: ${res.modelSummary.triangles} tris, ${res.modelSummary.materials} materials, hasUV=${res.modelSummary.hasAnyUV}`);
      }
      for (const e of [...res.errors, ...res.cacheErrors]) console.error(`  ERROR: ${e}`);
      for (const w of res.warnings) console.warn(`  WARN:  ${w}`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === 'fetch') {
    const res = await runFetch({
      recipePath: target,
      resolution: flags.res,
      offline: Boolean(flags.offline),
      onProgress: (m) => { if (!asJson) console.log(`  - ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[sculta-lookdev] ${res.offline ? 'Verified offline cache' : 'Cached'} ${res.textures.length} textures, ${res.hdris.length} HDRIs & OIDN (${res.oidn.file}, sha256=${res.oidn.sha256.slice(0, 12)}...)`,
      );
    }
    return;
  }

  if (cmd === 'serve') {
    const { url } = await runServe({ recipePath: target, root: flags.root, port: flags.port || 8788, resolution: flags.res });
    console.log(`[sculta-lookdev] Studio running at:\n  ${url}`);
    return;
  }

  if (cmd === 'render') {
    if (!asJson) {
      console.log(
        `[sculta-lookdev] Rendering ${flags.width || 1280}x${flags.height || 900} @ ${flags.samples || 24} spp (camera=${flags.camera || 'default'}, env=${flags.env || 'default'}, mode=${flags.mode || 'pbr'}, denoise=${!flags['no-denoise']})...`,
      );
    }
    const res = await runRender({
      recipePath: target,
      root: flags.root,
      outPath: flags.out,
      width: Number(flags.width || 1280),
      height: Number(flags.height || 900),
      samples: Number(flags.samples || 24),
      envKey: flags.env || '',
      camKey: flags.camera || '',
      mode: flags.mode || 'pbr',
      denoise: !flags['no-denoise'],
      resolution: flags.res,
      timeoutSec: Number(flags.timeout || 180),
      onLog: (m) => { if (!asJson) console.log(`  [gpu] ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[sculta-lookdev] OK (${res.durationSec}s) -> ${res.outPath} (${(res.bytes / 1024).toFixed(1)} KB)`);
    }
    return;
  }

  if (cmd === 'build') {
    const fallbackFiles = [];
    if (flags.fallback) {
      for (const part of String(flags.fallback).split(',')) {
        const idx = part.indexOf('=');
        if (idx > 0) fallbackFiles.push({ label: part.slice(0, idx), src: path.resolve(part.slice(idx + 1)) });
      }
    }
    if (!asJson) console.log(`[sculta-lookdev] Building static HTML bundle (${flags.res || '1k'})...`);
    const res = await runBuild({
      recipePath: target,
      root: flags.root,
      outDir: flags.out,
      resolution: flags.res || '1k',
      fallbackFiles,
      offline: Boolean(flags.offline),
      onProgress: (m) => { if (!asJson) console.log(`  ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[sculta-lookdev] Static site ready: ${res.outDir} (${res.fileCount} files, ${(res.totalBytes / 1024 / 1024).toFixed(2)} MB, ${res.textureCount} textures, ${res.hdriCount} HDRIs, ${res.fallbackCount} fallback photos)`,
      );
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2));
  } else {
    console.error(err.message || err);
  }
  process.exit(1);
});
