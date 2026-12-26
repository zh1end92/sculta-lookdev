#!/usr/bin/env node
import { ERROR_CODES, LookdevError, formatSuccessJson, formatErrorJson } from '../lib/core/errors.mjs';
import { PKG_VERSION } from '../lib/core/version.mjs';
import {
  runInspect,
  runPresets,
  runInit,
  runValidate,
  runFetch,
  runServe,
  runRender,
} from '../lib/runtime/workflows.mjs';

const BOOL_FLAGS = new Set(['json', 'offline', 'no-denoise', 'contact-sheet', 'help', 'h']);
const MULTI_FLAGS = new Set(['mat']);
const COMMAND_FLAGS = Object.freeze({
  presets: new Set(['json', 'help', 'h']),
  inspect: new Set(['json', 'help', 'h']),
  init: new Set(['out', 'root', 'env', 'backdrop', 'res', 'mat', 'source', 'name', 'json', 'help', 'h']),
  validate: new Set(['root', 'res', 'offline', 'json', 'help', 'h']),
  fetch: new Set(['root', 'res', 'offline', 'json', 'help', 'h']),
  serve: new Set(['port', 'root', 'env', 'camera', 'backdrop', 'mat', 'source', 'res', 'no-denoise', 'offline', 'json', 'help', 'h']),
  render: new Set([
    'out', 'root', 'env', 'camera', 'views', 'turntable', 'contact-sheet',
    'backdrop', 'mat', 'source', 'res', 'quality',
    'width', 'height', 'samples', 'mode', 'no-denoise', 'offline', 'timeout', 'json', 'help', 'h',
  ]),
});

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (BOOL_FLAGS.has(k)) {
        flags[k] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        if (MULTI_FLAGS.has(k)) {
          flags[k] = flags[k] ? [...flags[k], next] : [next];
        } else {
          flags[k] = next;
        }
        i++;
      } else {
        flags[k] = true;
      }
    } else if (a === '-h') {
      flags.help = true;
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function validateCommandFlags(cmd, flags) {
  const allowed = COMMAND_FLAGS[cmd];
  if (!allowed) return;
  const unknown = Object.keys(flags).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    const allowedList = [...allowed].filter((f) => f !== 'h').map((f) => `--${f}`).join(', ');
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Unknown flag(s) for "${cmd}": ${unknown.map((f) => `--${f}`).join(', ')}.`,
      { hint: `Valid flags for "${cmd}": ${allowedList}.` },
    );
  }
}

function parsePositiveInt(val, flagName) {
  if (val === undefined) return undefined;
  if (typeof val === 'boolean' || String(val).trim() === '') {
    throw new LookdevError(ERROR_CODES.INVALID_ARGS, `Flag --${flagName} requires a positive integer value.`);
  }
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new LookdevError(ERROR_CODES.INVALID_ARGS, `Flag --${flagName} must be a positive integer (got "${val}").`);
  }
  return n;
}

function parsePort(val) {
  const n = parsePositiveInt(val, 'port');
  if (n === undefined) return 8788;
  if (n > 65535) {
    throw new LookdevError(ERROR_CODES.INVALID_ARGS, `Flag --port must be an integer between 1 and 65535 (got "${val}").`);
  }
  return n;
}

function printHelp() {
  console.log(`sculta-lookdev v${PKG_VERSION} — Photorealistic PBR & WebGPU Path-Tracing Preview for Sculta 0.5.0

Usage:
  sculta-lookdev inspect  <model.glb>                 [--json]
  sculta-lookdev presets                              [--json]
  sculta-lookdev render   <model.glb | recipe.json>   [--out <preview.png | dir>] [--quality fast|standard|high]
                                                      [--mat name=preset,...] [--source procedural|polyhaven]
                                                      [--env <name>] [--camera <name>] [--backdrop none|plane|cyclorama]
                                                      [--views 4|quad|hero4|all|v1,v2,...] [--turntable N] [--contact-sheet]
                                                      [--res 1k|2k|4k] [--width N] [--height N] [--samples N]
                                                      [--mode pbr|raw] [--no-denoise] [--offline] [--root <dir>] [--json]
  sculta-lookdev serve    <model.glb | recipe.json>   [--port 8788] [--mat name=preset,...] [--source procedural|polyhaven]
                                                      [--env <name>] [--camera <name>] [--backdrop none|plane|cyclorama]
                                                      [--res 1k|2k|4k] [--no-denoise] [--offline] [--root <dir>] [--json]
  sculta-lookdev init     <model.glb>                 [--out <recipe.json>] [--env studio|studio_softbox|daylight|...]
                                                      [--backdrop none|plane|cyclorama] [--mat name=preset,...]
                                                      [--source procedural|polyhaven] [--res 1k|2k|4k] [--root <dir>] [--json]
  sculta-lookdev validate <recipe.json>               [--res 1k|2k|4k] [--offline] [--root <dir>] [--json]
  sculta-lookdev fetch    <recipe.json>               [--res 1k|2k|4k] [--offline] [--root <dir>] [--json]
  sculta-lookdev-mcp                                  (Official-SDK stdio MCP server)
`);
}

function requireTarget(cmd, target) {
  if (!target) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Missing required input path for "${cmd}".`,
      { hint: 'Run `sculta-lookdev --help` to see usage.' },
    );
  }
  return target;
}

let currentCmd = 'cli';

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const target = pos[1];
  const asJson = Boolean(flags.json);
  currentCmd = cmd || 'help';

  if (flags.help || flags.h) {
    printHelp();
    process.exit(0);
  }
  if (!cmd) {
    const unknownTop = Object.keys(flags).filter((k) => k !== 'json');
    if (unknownTop.length > 0) {
      throw new LookdevError(
        ERROR_CODES.INVALID_ARGS,
        `Unknown flag(s): ${unknownTop.map((f) => `--${f}`).join(', ')}.`,
        { hint: 'Run `sculta-lookdev --help` to see valid commands and flags.' },
      );
    }
    printHelp();
    process.exit(0);
  }

  validateCommandFlags(cmd, flags);

  if (cmd === 'presets') {
    const res = runPresets();
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      console.log('Material presets:');
      for (const m of res.data.materials) console.log(`  - ${m.id.padEnd(18)} ${m.description}`);
      console.log('\nEnvironment presets:');
      for (const e of res.data.environments) console.log(`  - ${e.id.padEnd(22)} ${e.description}`);
      console.log('\nQuality tiers:');
      for (const [k, q] of Object.entries(res.data.qualities)) {
        console.log(`  - ${k.padEnd(15)} ${q.width}x${q.height} @ ${q.samples} spp (denoise=${q.denoise})`);
      }
      console.log(`\nUV modes: ${res.data.uvModes.join(', ')}`);
      console.log(`Backdrop styles: ${res.data.backdropStyles.join(', ')}`);
      console.log(`Standard views: ${res.data.standardViews.join(', ')} (aliases: ${Object.keys(res.data.viewAliases).join(', ')}, all)`);
      console.log(`Turntable steps: ${res.data.turntableRange.min}..${res.data.turntableRange.max}`);
    }
    return;
  }

  if (cmd === 'inspect') {
    const res = await runInspect({ modelPath: requireTarget(cmd, target) });
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      const d = res.data;
      console.log(`[sculta-lookdev] ${d.file}`);
      console.log(`  generator: ${d.sculta.generator} | ${d.totalTriangles} tris | size=[${d.bbox.size.join(', ')}] m | UV=${d.hasAnyUV} | vcolor=${d.hasAnyVertexColors} | embeddedTex=${d.hasAnyEmbeddedTexture}`);
      console.log(`  materials (${d.materials.length}): ${d.materials.map((m) => `${m.name} (${m.areaPct}%)`).join(', ') || 'none'}`);
      if (d.unassignedParts.length > 0) {
        console.log(`  unassigned parts (${d.unassignedParts.length}): ${d.unassignedParts.map((p) => p.partName).join(', ')}`);
      }
      if (d.cameras.length > 0) console.log(`  cameras (${d.cameras.length}): ${d.cameras.map((c) => c.name).join(', ')}`);
      if (d.lights.length > 0) console.log(`  lights (${d.lights.length}): ${d.lights.map((l) => `${l.name}:${l.type}`).join(', ')}`);
      for (const w of res.warnings) console.warn(`  WARN [${w.code}]: ${w.message}`);
    }
    return;
  }

  if (cmd === 'init') {
    const res = await runInit({
      modelPath: requireTarget(cmd, target),
      outPath: flags.out,
      root: flags.root,
      environment: flags.env || 'studio',
      backdrop: flags.backdrop,
      resolution: flags.res || '1k',
      matFlag: flags.mat,
      materialSource: flags.source,
      name: flags.name,
    });
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      console.log(`[sculta-lookdev] Created starter recipe -> ${res.data.recipePath}`);
      console.log(`  resolution=${res.data.resolution} uvMode=${res.data.uvMode} env=${res.data.environment} camera=${res.data.defaultCamera}`);
      console.log(`  model materials (${res.data.materialsInModel.length}): ${res.data.materialsInModel.map((m) => `${m.name} (${m.areaPct}%)`).join(', ') || 'none'}`);
      console.log(`  available presets: ${res.data.availablePresets.join(', ')}`);
      for (const w of res.warnings) console.warn(`  WARN [${w.code}]: ${w.message}`);
    }
    return;
  }

  if (cmd === 'validate') {
    const res = await runValidate({
      recipePath: requireTarget(cmd, target),
      root: flags.root,
      resolution: flags.res,
      offline: Boolean(flags.offline),
    });
    if (asJson) {
      if (res.ok) {
        console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
      } else {
        const allErrs = [...res.data.errors, ...res.data.cacheErrors];
        const first = allErrs[0] || { code: ERROR_CODES.INVALID_RECIPE, message: 'Validation failed.' };
        console.log(JSON.stringify({
          ok: false,
          command: cmd,
          error: { ...first, details: allErrs },
          data: res.data,
          warnings: res.warnings,
        }, null, 2));
      }
    } else {
      console.log(`[sculta-lookdev] Validate ${res.data.recipePath}: ${res.ok ? 'PASS' : 'FAIL'} (res=${res.data.resolution})`);
      if (res.data.modelSummary) {
        const s = res.data.modelSummary;
        console.log(`  model: ${s.triangles} tris, ${s.materials} materials, ${s.cameras} cameras, ${s.lights} lights, hasUV=${s.hasAnyUV}`);
      }
      for (const e of [...res.data.errors, ...res.data.cacheErrors]) console.error(`  ERROR [${e.code}]: ${e.message}`);
      for (const w of res.warnings) console.warn(`  WARN  [${w.code}]: ${w.message}`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === 'fetch') {
    const res = await runFetch({
      recipePath: requireTarget(cmd, target),
      root: flags.root,
      resolution: flags.res,
      offline: Boolean(flags.offline),
      onProgress: (m) => { if (!asJson) console.log(`  - ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      const oidnInfo = res.data.oidn ? `${res.data.oidn.file} (sha256=${res.data.oidn.sha256.slice(0, 12)}...)` : 'disabled';
      console.log(
        `[sculta-lookdev] ${res.data.offline ? 'Verified offline cache' : 'Cached'} (${res.data.resolution}): ${res.data.textures.length} textures, ${res.data.hdris.length} HDRIs, OIDN=${oidnInfo}`,
      );
      for (const w of res.warnings) console.warn(`  WARN [${w.code}]: ${w.message}`);
    }
    return;
  }

  if (cmd === 'serve') {
    const res = await runServe({
      inputPath: requireTarget(cmd, target),
      root: flags.root,
      port: parsePort(flags.port),
      envKey: flags.env || '',
      camKey: flags.camera || '',
      backdrop: flags.backdrop,
      matFlag: flags.mat,
      materialSource: flags.source,
      resolution: flags.res,
      denoise: flags['no-denoise'] ? false : undefined,
      offline: Boolean(flags.offline),
      onProgress: (m) => { if (!asJson) console.log(`  - ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      console.log(`[sculta-lookdev] Studio running at:\n  ${res.data.url}`);
      for (const w of res.warnings) console.warn(`  WARN [${w.code}]: ${w.message}`);
    }
    return;
  }

  if (cmd === 'render') {
    const targetPath = requireTarget(cmd, target);
    if (flags.views === true) {
      throw new LookdevError(
        ERROR_CODES.INVALID_ARGS,
        'Flag --views requires a view preset ("4", "quad", "hero4", "all") or comma-separated view/camera names.',
        { hint: 'Examples: --views 4 | --views hero4 | --views front,right,back,left | --views all' },
      );
    }
    const res = await runRender({
      inputPath: targetPath,
      root: flags.root,
      outPath: flags.out,
      envKey: flags.env || '',
      camKey: flags.camera || '',
      views: flags.views,
      turntable: flags.turntable !== undefined ? parsePositiveInt(flags.turntable, 'turntable') : undefined,
      contactSheet: Boolean(flags['contact-sheet']),
      backdrop: flags.backdrop,
      matFlag: flags.mat,
      materialSource: flags.source,
      resolution: flags.res,
      quality: flags.quality,
      width: parsePositiveInt(flags.width, 'width'),
      height: parsePositiveInt(flags.height, 'height'),
      samples: parsePositiveInt(flags.samples, 'samples'),
      mode: flags.mode || 'pbr',
      denoise: flags['no-denoise'] ? false : undefined,
      offline: Boolean(flags.offline),
      timeoutSec: parsePositiveInt(flags.timeout, 'timeout'),
      onProgress: (m) => { if (!asJson) console.log(`  - ${m}`); },
      onLog: (m) => { if (!asJson) console.log(`  [gpu] ${m}`); },
    });
    if (asJson) {
      console.log(JSON.stringify(formatSuccessJson(cmd, res.data, res.warnings), null, 2));
    } else {
      const d = res.data;
      if (d.batch) {
        console.log(
          `[sculta-lookdev] OK (${d.durationSec}s, ${d.frameCount} views, ${d.width}x${d.height} @ ${d.samples} spp, quality=${d.quality})`,
        );
        for (const f of d.frames) {
          console.log(`  - ${f.view.padEnd(14)} -> ${f.outPath} (${(f.bytes / 1024).toFixed(1)} KB)`);
        }
        if (d.contactSheetPath) {
          console.log(`  - contact_sheet  -> ${d.contactSheetPath} (${(d.contactSheetBytes / 1024).toFixed(1)} KB)`);
        }
      } else {
        console.log(
          `[sculta-lookdev] OK (${d.durationSec}s, ${d.width}x${d.height} @ ${d.samples} spp, quality=${d.quality}) -> ${d.outPath} (${(d.bytes / 1024).toFixed(1)} KB)`,
        );
      }
      for (const w of res.warnings) console.warn(`  WARN [${w.code}]: ${w.message}`);
    }
    return;
  }

  throw new LookdevError(ERROR_CODES.INVALID_ARGS, `Unknown command "${cmd}".`, {
    hint: 'Valid commands: inspect, presets, render, serve, init, validate, fetch.',
  });
}

main().catch((err) => {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(formatErrorJson(currentCmd, err), null, 2));
  } else {
    if (err instanceof LookdevError) {
      console.error(`ERROR [${err.code}]: ${err.message}`);
      if (err.hint) console.error(`Hint: ${err.hint}`);
    } else {
      console.error(err?.message || err);
    }
  }
  process.exit(1);
});
