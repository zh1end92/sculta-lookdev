import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ERROR_CODES, WARNING_CODES, LookdevError, makeWarning } from '../core/errors.mjs';
import { DEFAULT_RESOLUTION, getEffectiveResolution, getOidnWeightUrl } from '../core/cache.mjs';
import { ensureOidnWeights } from '../core/oidn.mjs';
import { resolveRecipeAssets } from '../core/polyhaven.mjs';
import { inspectScultaGlbFile } from '../core/sculta-glb.mjs';
import { MATERIAL_PRESETS, ENVIRONMENT_PRESETS, listPresetCatalog } from '../core/presets.mjs';
import {
  parseInlineMaterials,
  buildStarterRecipe,
  buildSessionRecipe,
  validateRecipe,
  checkModelMaterialCoverage,
} from '../core/recipe.mjs';
import {
  resolveBatchRenderPlan,
  resolveBatchOutputPaths,
} from '../core/views.mjs';
import {
  PKG_ROOT,
  resolveWorkspaceRoot,
  toWorkspaceUrlPath,
  resolveModelFilePath,
} from './workspace-paths.mjs';
import { createStudioServer } from './server.mjs';
import { runWithHeadlessBrowser } from './browser.mjs';

async function readRecipeJson(recipePath) {
  const abs = path.resolve(recipePath);
  let rawText;
  try {
    rawText = await fsp.readFile(abs, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new LookdevError(ERROR_CODES.FILE_NOT_FOUND, `Recipe file not found: ${abs}`, {
        hint: 'Check the recipe path, or run `sculta-lookdev init <model.glb>` to create one.',
      });
    }
    throw err;
  }
  try {
    return { absPath: abs, recipe: JSON.parse(rawText.replace(/^\uFEFF/, '')) };
  } catch (err) {
    throw new LookdevError(ERROR_CODES.INVALID_RECIPE, `Invalid JSON in recipe "${abs}": ${err.message}`, {
      hint: 'Fix the JSON syntax in the recipe file.',
    });
  }
}

function dedupeWarnings(list) {
  const seen = new Set();
  const out = [];
  for (const w of list) {
    const key = `${w.code}::${w.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(w);
    }
  }
  return out;
}

/** Fast read-only inspection of a Sculta `.glb` file (no GPU, no network). */
export async function runInspect({ modelPath } = {}) {
  const inspection = await inspectScultaGlbFile(modelPath);
  const warnings = [...inspection.warnings];
  if (inspection.unassignedParts.length > 0) {
    warnings.push(
      makeWarning(
        WARNING_CODES.UNASSIGNED_PART,
        `${inspection.unassignedParts.length} part(s) have no Sculta mat(...): ${inspection.unassignedParts.map((p) => p.partName).join(', ')}.`,
        'These parts will still preview natively. Add `| mat("<name>", ...)` in Sculta to bind LookDev presets.',
      ),
    );
  }
  return {
    data: {
      file: inspection.file,
      bytes: inspection.bytes,
      sculta: inspection.sculta,
      totalTriangles: inspection.totalTriangles,
      instanceCount: inspection.instanceCount,
      hasAnyUV: inspection.hasAnyUV,
      allHaveUV: inspection.allHaveUV,
      hasAnyVertexColors: inspection.hasAnyVertexColors,
      hasAnyEmbeddedTexture: inspection.hasAnyEmbeddedTexture,
      bbox: inspection.bbox,
      materials: inspection.materials,
      unassignedParts: inspection.unassignedParts,
      cameras: inspection.cameras,
      lights: inspection.lights,
      availablePresets: Object.keys(MATERIAL_PRESETS),
      availableEnvironments: Object.keys(ENVIRONMENT_PRESETS),
    },
    warnings: dedupeWarnings(warnings),
  };
}

/** Lists curated explicit material presets, environment presets, and quality tiers. */
export function runPresets() {
  return { data: listPresetCatalog(), warnings: [] };
}

/** Creates a minimal, clean starter recipe from a Sculta `.glb` without black-box name guessing. */
export async function runInit({
  modelPath,
  outPath,
  root,
  environment = 'studio',
  resolution = DEFAULT_RESOLUTION,
  matFlag,
  materialSource = undefined,
  backdrop = undefined,
  name,
} = {}) {
  const absModel = path.resolve(modelPath);
  const workspaceRoot = resolveWorkspaceRoot(root, absModel);
  const inspection = await inspectScultaGlbFile(absModel);
  const modelRel = toWorkspaceUrlPath(workspaceRoot, absModel).replace(/^\//, '');
  const inlineMaterials = parseInlineMaterials(matFlag, materialSource);

  const baseName = path.basename(absModel, path.extname(absModel));
  const targetOut = path.resolve(outPath || path.join(workspaceRoot, 'recipes', `${baseName}.lookdev.json`));

  const recipe = buildStarterRecipe(inspection, {
    modelUrl: modelRel,
    name: name || baseName,
    environment,
    resolution,
    inlineMaterials,
    backdrop,
  });

  await fsp.mkdir(path.dirname(targetOut), { recursive: true });
  await fsp.writeFile(targetOut, JSON.stringify(recipe, null, 2) + '\n', 'utf8');

  const warnings = [...inspection.warnings];
  if (inspection.unassignedParts.length > 0) {
    warnings.push(
      makeWarning(
        WARNING_CODES.UNASSIGNED_PART,
        `${inspection.unassignedParts.length} part(s) have no Sculta mat(...): ${inspection.unassignedParts.map((p) => p.partName).join(', ')}.`,
        'Add `| mat("<name>", ...)` in Sculta if you want to override them in the recipe.',
      ),
    );
  }

  return {
    data: {
      recipePath: targetOut,
      workspaceRoot,
      model: absModel,
      resolution: recipe.resolution,
      uvMode: recipe.uvMode,
      environment: recipe.environment,
      backdrop: recipe.render?.groundBackdrop?.style || 'none',
      defaultCamera: recipe.defaultCamera,
      modelCamerasImported: inspection.cameras.map((c) => c.name),
      modelLightsDetected: inspection.lights.length,
      materialsInModel: inspection.materials.map((m) => ({
        name: m.name,
        areaPct: m.areaPct,
        hasUV: m.hasUV,
        hasEmbeddedTexture: m.hasBaseColorTexture || m.hasEmissiveTexture,
      })),
      boundMaterials: Object.keys(recipe.materials),
      availablePresets: Object.keys(MATERIAL_PRESETS),
    },
    warnings: dedupeWarnings(warnings),
  };
}

/** Validates recipe schema, Sculta GLB material contract, and (with --offline) local cache integrity. */
export async function runValidate({ recipePath, root, resolution, offline = false } = {}) {
  const { absPath, recipe } = await readRecipeJson(recipePath);
  const workspaceRoot = resolveWorkspaceRoot(root, absPath);
  const effectiveRes = getEffectiveResolution(recipe, resolution);

  let glbInspection = null;
  let glbError = null;
  if (recipe?.model && typeof recipe.model === 'string' && !/^https?:\/\//i.test(recipe.model.trim())) {
    try {
      const modelAbs = resolveModelFilePath(workspaceRoot, recipe.model);
      if (fs.existsSync(modelAbs)) {
        glbInspection = await inspectScultaGlbFile(modelAbs);
      }
    } catch (err) {
      glbError = err instanceof LookdevError
        ? err.toJSON()
        : { code: ERROR_CODES.UNSUPPORTED_GLB, message: err.message };
    }
  }

  const report = validateRecipe(recipe, { workspaceRoot, glbInspection });
  if (glbError && !report.errors.some((e) => e.code === glbError.code)) {
    report.errors.push(glbError);
    report.valid = false;
  }

  const cacheErrors = [];
  if (offline && report.valid && glbInspection) {
    try {
      const { sessionRecipe } = buildSessionRecipe({
        rawRecipe: recipe,
        inspection: glbInspection,
        modelUrl: recipe.model,
        resolutionOverride: effectiveRes,
      });
      await resolveRecipeAssets(PKG_ROOT, sessionRecipe, effectiveRes, { offline: true });
      if (sessionRecipe.render?.denoise !== false) {
        await ensureOidnWeights(PKG_ROOT, { offline: true });
      }
    } catch (err) {
      cacheErrors.push(
        err instanceof LookdevError
          ? err.toJSON()
          : { code: ERROR_CODES.CACHE_MISSING, message: err.message },
      );
    }
  }

  const ok = report.valid && cacheErrors.length === 0;
  return {
    ok,
    data: {
      recipePath: absPath,
      workspaceRoot,
      resolution: effectiveRes,
      offline,
      valid: ok,
      errors: report.errors,
      cacheErrors,
      unmatchedInModel: report.unmatchedInModel,
      unusedInRecipe: report.unusedInRecipe,
      unassignedParts: report.unassignedParts,
      modelSummary: glbInspection
        ? {
            triangles: glbInspection.totalTriangles,
            materials: glbInspection.materials.length,
            cameras: glbInspection.cameras.length,
            lights: glbInspection.lights.length,
            hasAnyUV: glbInspection.hasAnyUV,
            hasAnyVertexColors: glbInspection.hasAnyVertexColors,
            hasAnyEmbeddedTexture: glbInspection.hasAnyEmbeddedTexture,
            size: glbInspection.bbox.size,
          }
        : null,
    },
    warnings: dedupeWarnings(report.warnings),
  };
}

/** Downloads (or strictly verifies in --offline mode) all Poly Haven & OIDN assets for a recipe. */
export async function runFetch({ recipePath, root, resolution, offline = false, onProgress = () => {} } = {}) {
  const { absPath, recipe } = await readRecipeJson(recipePath);
  const workspaceRoot = resolveWorkspaceRoot(root, absPath);
  const effectiveRes = getEffectiveResolution(recipe, resolution);

  let glbInspection = null;
  if (recipe?.model && typeof recipe.model === 'string' && !/^https?:\/\//i.test(recipe.model.trim())) {
    const modelAbs = resolveModelFilePath(workspaceRoot, recipe.model);
    if (fs.existsSync(modelAbs)) {
      glbInspection = await inspectScultaGlbFile(modelAbs);
    }
  }

  // Validate recipe structure and expand presets so preset-based Poly Haven refs are fetched too
  const report = validateRecipe(recipe, { workspaceRoot, glbInspection });
  if (!report.valid) {
    const first = report.errors[0];
    throw new LookdevError(first.code, report.errors.map((e) => e.message).join('; '), {
      hint: first.hint,
      details: report.errors,
    });
  }

  const fallbackInspection = {
    file: recipe.model || absPath,
    bbox: { center: [0, 0, 0], size: [2, 2, 2], min: [-1, -1, -1], max: [1, 1, 1], diagonal: 3.464 },
    allHaveUV: false,
    cameras: [],
    lights: [],
  };
  const { sessionRecipe } = buildSessionRecipe({
    rawRecipe: recipe,
    inspection: glbInspection || fallbackInspection,
    modelUrl: recipe.model,
    resolutionOverride: effectiveRes,
  });

  const assets = await resolveRecipeAssets(PKG_ROOT, sessionRecipe, effectiveRes, { offline, onProgress });
  const oidn = sessionRecipe.render?.denoise !== false
    ? await ensureOidnWeights(PKG_ROOT, { offline })
    : null;

  return {
    data: {
      recipePath: absPath,
      resolution: effectiveRes,
      offline,
      textures: Object.keys(assets.textures),
      hdris: Object.keys(assets.hdris),
      textureResolutions: Object.fromEntries(
        Object.entries(assets.textures).map(([id, item]) => [id, item.sourceResolution]),
      ),
      hdriResolutions: Object.fromEntries(
        Object.entries(assets.hdris).map(([id, item]) => [id, item.sourceResolution]),
      ),
      oidn: oidn
        ? { file: oidn.file, bytes: oidn.bytes, sha256: oidn.sha256, cached: oidn.cached }
        : null,
    },
    warnings: dedupeWarnings(assets.warnings || []),
  };
}

/**
 * Prepares a normalized, self-contained in-memory LookDev session for EITHER a direct `.glb`
 * OR a `.json` recipe, auto-fetching missing cached assets unless `offline: true`.
 */
export async function prepareSession({
  inputPath,
  root,
  envKey = '',
  camKey = '',
  matFlag,
  materialSource = undefined,
  backdrop = undefined,
  resolution,
  quality,
  width,
  height,
  samples,
  denoise,
  offline = false,
  onProgress = () => {},
  oidnUrlOverride = null,
  beforeAssetFetch = null,
} = {}) {
  const absInput = path.resolve(inputPath);
  const ext = path.extname(absInput).toLowerCase();
  if (ext !== '.glb' && ext !== '.json') {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Unsupported input "${inputPath}". Expected a Sculta .glb model or a .json recipe.`,
      { hint: 'Pass either `model.glb` for instant preview or `recipe.json` for a saved LookDev recipe.' },
    );
  }

  const inlineMaterials = parseInlineMaterials(matFlag, materialSource);
  let workspaceRoot;
  let rawRecipe = null;
  let inspection;
  let modelUrl;
  const warnings = [];

  if (ext === '.glb') {
    workspaceRoot = resolveWorkspaceRoot(root, absInput);
    inspection = await inspectScultaGlbFile(absInput);
    modelUrl = toWorkspaceUrlPath(workspaceRoot, absInput);
  } else {
    const loaded = await readRecipeJson(absInput);
    rawRecipe = loaded.recipe;
    workspaceRoot = resolveWorkspaceRoot(root, loaded.absPath);
    if (typeof rawRecipe?.model === 'string' && /^https?:\/\//i.test(rawRecipe.model.trim())) {
      throw new LookdevError(
        ERROR_CODES.INVALID_RECIPE,
        `Remote HTTP(S) model URL "${rawRecipe.model}" is not supported.`,
        { hint: 'Keep recipe.model as a local path relative to --root (e.g. "dist/model.glb").' },
      );
    }
    const modelAbs = resolveModelFilePath(workspaceRoot, rawRecipe?.model);
    inspection = await inspectScultaGlbFile(modelAbs);
    // Validate recipe schema (with model cameras) & file existence; material coverage is evaluated ONCE
    // below against the final merged materials (recipe + CLI --mat).
    const report = validateRecipe(rawRecipe, { workspaceRoot, glbInspection: inspection });
    if (!report.valid) {
      const first = report.errors[0];
      throw new LookdevError(first.code, report.errors.map((e) => e.message).join('; '), {
        hint: first.hint,
        details: report.errors,
      });
    }
    modelUrl = toWorkspaceUrlPath(workspaceRoot, modelAbs);
  }

  const { sessionRecipe, effective } = buildSessionRecipe({
    rawRecipe,
    inspection,
    modelUrl,
    envKey,
    camKey,
    inlineMaterials,
    materialSource,
    backdrop,
    resolutionOverride: resolution,
    quality,
    width,
    height,
    samples,
    denoise,
  });

  // Single canonical model-vs-material coverage check against the merged effective materials
  const coverage = checkModelMaterialCoverage(inspection, sessionRecipe.materials, {
    warnUnmatchedWhenEmpty: false,
  });
  warnings.push(...coverage.warnings);

  // Run caller-provided synchronous preflight (e.g. multi-view / turntable validation) BEFORE any network or cache I/O
  if (typeof beforeAssetFetch === 'function') {
    beforeAssetFetch({ sessionRecipe, effective, inspection, workspaceRoot });
  }

  // Auto-fetch missing Poly Haven textures/HDRIs and OIDN weights (unless --offline)
  const resolvedAssets = await resolveRecipeAssets(PKG_ROOT, sessionRecipe, effective.resolution, {
    offline,
    onProgress,
  });
  warnings.push(...(resolvedAssets.warnings || []));

  let oidnUrl = oidnUrlOverride || getOidnWeightUrl();
  if (!oidnUrlOverride && effective.denoise) {
    const oidn = await ensureOidnWeights(PKG_ROOT, { offline });
    oidnUrl = oidn.url;
  }

  return {
    session: {
      recipe: sessionRecipe,
      resolvedAssets,
      oidnUrl,
    },
    effective,
    workspaceRoot,
    warnings: dedupeWarnings(warnings),
  };
}

/** Launches the interactive WebGPU studio server for a `.glb` model or `.json` recipe. */
export async function runServe({
  inputPath,
  root,
  port = 8788,
  envKey = '',
  camKey = '',
  matFlag,
  materialSource = undefined,
  backdrop = undefined,
  resolution,
  denoise,
  offline = false,
  onProgress = () => {},
} = {}) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid port "${port}". Expected an integer between 1 and 65535.`,
      { hint: 'Example: --port 8788' },
    );
  }

  const { session, effective, workspaceRoot, warnings } = await prepareSession({
    inputPath,
    root,
    envKey,
    camKey,
    matFlag,
    materialSource,
    backdrop,
    resolution,
    denoise,
    offline,
    onProgress,
  });

  const sessionId = `serve_${Date.now()}`;
  const params = new URLSearchParams({
    sessionId,
    env: effective.env,
    camera: effective.camera,
  });
  const studioUrl = `/sculta-lookdev/studio/index.html?${params.toString()}`;

  const server = createStudioServer({
    workspaceRoot,
    defaultRedirect: studioUrl,
    getSession: (id) => (!id || id === sessionId ? session : null),
  });
  await new Promise((res) => server.listen(Number(port), '127.0.0.1', res));

  return {
    server,
    data: {
      url: `http://127.0.0.1:${port}/`,
      studioUrl,
      workspaceRoot,
      resolution: effective.resolution,
      camera: effective.camera,
      env: effective.env,
      backdrop: effective.backdrop,
    },
    warnings,
  };
}

/** Headless WebGPU path-traced PNG render (single-view or single-session multi-view / turntable batch). */
export async function runRender({
  inputPath,
  root,
  outPath,
  envKey = '',
  camKey = '',
  views = undefined,
  turntable = undefined,
  contactSheet = false,
  matFlag,
  materialSource = undefined,
  backdrop = undefined,
  resolution,
  quality,
  width,
  height,
  samples,
  mode = 'pbr',
  denoise,
  offline = false,
  timeoutSec,
  onProgress = () => {},
  onLog = () => {},
  oidnUrlOverride = null,
} = {}) {
  if (mode !== 'pbr' && mode !== 'raw') {
    throw new LookdevError(ERROR_CODES.INVALID_ARGS, `Invalid render mode "${mode}" (expected "pbr" or "raw").`);
  }

  const baseName = path.basename(path.resolve(inputPath), path.extname(inputPath)).replace(/\.lookdev$/, '');
  let batchPlan = null;
  let batchPaths = null;

  const { session, effective, workspaceRoot, warnings } = await prepareSession({
    inputPath,
    root,
    envKey,
    camKey,
    matFlag,
    materialSource,
    backdrop,
    resolution,
    quality,
    width,
    height,
    samples,
    denoise,
    offline,
    onProgress,
    oidnUrlOverride,
    beforeAssetFetch: ({ sessionRecipe, effective: eff, workspaceRoot: wsRoot }) => {
      batchPlan = resolveBatchRenderPlan({
        views,
        turntable,
        contactSheet: Boolean(contactSheet),
        sessionRecipe,
        bbox: sessionRecipe.bbox,
        baseCamKey: eff.camera,
      });
      if (batchPlan) {
        batchPaths = resolveBatchOutputPaths({
          outPath,
          workspaceRoot: wsRoot,
          baseName,
          batchPlan,
        });
      }
    },
  });

  const sessionId = `job_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;

  let targetOut = null;
  let initialCamKey = effective.camera;
  const savedFrames = new Map();
  let contactSheetBytes = null;

  if (batchPlan) {
    Object.assign(session.recipe.cameras, batchPlan.extraCameras);
    session.batch = {
      type: batchPlan.batchType,
      shots: batchPlan.shots.map((s) => ({ key: s.key, label: s.label })),
      contactSheet: batchPlan.contactSheet,
    };
    initialCamKey = batchPlan.shots[0].key;
  } else {
    targetOut = path.resolve(outPath || path.join(workspaceRoot, 'dist', `${baseName}_preview.png`));
  }

  const effectiveTimeoutSec =
    timeoutSec !== undefined && timeoutSec !== null
      ? Number(timeoutSec)
      : batchPlan
        ? Math.max(180, batchPlan.shots.length * 45)
        : 180;

  let settled = false;
  let finishResolve;
  let finishReject;
  const resultPromise = new Promise((res, rej) => {
    finishResolve = (v) => { if (!settled) { settled = true; res(v); } };
    finishReject = (e) => { if (!settled) { settled = true; rej(e); } };
  });

  const browserWarnings = [];
  const server = createStudioServer({
    workspaceRoot,
    getSession: (id) => (id === sessionId ? session : null),
    onLog: (id, msg) => {
      if (id !== sessionId) return;
      if (msg.startsWith('warning:')) {
        const rest = msg.slice('warning:'.length);
        const colon = rest.indexOf(':');
        if (colon > 0 && rest.slice(0, colon).startsWith('WARN_')) {
          const wCode = rest.slice(0, colon);
          // WARN_UNMATCHED_MATERIAL is already computed canonically by checkModelMaterialCoverage in prepareSession
          if (wCode !== WARNING_CODES.UNMATCHED_MATERIAL) {
            browserWarnings.push(makeWarning(wCode, rest.slice(colon + 1).trim()));
          }
        }
      }
      onLog(msg);
    },
    onSave: async (id, buf, shot) => {
      if (id !== sessionId) return;
      try {
        if (!batchPlan) {
          await fsp.mkdir(path.dirname(targetOut), { recursive: true });
          await fsp.writeFile(targetOut, buf);
          finishResolve({ bytes: buf.length });
          return;
        }
        if (shot === '__contact_sheet') {
          if (!batchPaths.contactSheetPath) {
            throw new LookdevError(ERROR_CODES.RENDER_FAILED, 'Unexpected contact sheet upload.');
          }
          await fsp.mkdir(path.dirname(batchPaths.contactSheetPath), { recursive: true });
          await fsp.writeFile(batchPaths.contactSheetPath, buf);
          contactSheetBytes = buf.length;
          return;
        }
        const frameOut = batchPaths.framePaths[shot];
        if (!frameOut) {
          throw new LookdevError(ERROR_CODES.RENDER_FAILED, `Unexpected batch shot "${shot}".`);
        }
        await fsp.mkdir(path.dirname(frameOut), { recursive: true });
        await fsp.writeFile(frameOut, buf);
        savedFrames.set(shot, { outPath: frameOut, bytes: buf.length });
      } catch (err) {
        finishReject(err);
        throw err;
      }
    },
    onDone: (id) => {
      if (id !== sessionId || !batchPlan) return;
      const missing = batchPlan.shots.filter((s) => !savedFrames.has(s.key)).map((s) => s.key);
      if (missing.length > 0) {
        finishReject(
          new LookdevError(
            ERROR_CODES.RENDER_FAILED,
            `Batch render finished with missing shot(s): ${missing.join(', ')}.`,
          ),
        );
        return;
      }
      if (batchPlan.contactSheet && contactSheetBytes == null) {
        finishReject(
          new LookdevError(ERROR_CODES.RENDER_FAILED, 'Batch render finished without saving contact sheet.'),
        );
        return;
      }
      finishResolve({ batchDone: true });
    },
    onError: (id, msg) => {
      if (id !== sessionId) return;
      finishReject(new LookdevError(ERROR_CODES.RENDER_FAILED, `Browser render error: ${msg}`));
    },
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  const params = new URLSearchParams({
    sessionId,
    saveId: sessionId,
    headless: '1',
    width: String(effective.width),
    height: String(effective.height),
    samples: String(effective.samples),
    mode,
    denoise: effective.denoise ? '1' : '0',
    env: effective.env,
    camera: initialCamKey,
  });

  const url = `http://127.0.0.1:${port}/sculta-lookdev/studio/index.html?${params.toString()}`;
  const t0 = Date.now();

  try {
    const result = await runWithHeadlessBrowser({
      url,
      width: effective.width,
      height: effective.height,
      sessionId,
      timeoutSec: effectiveTimeoutSec,
      resultPromise,
    });
    const durationSec = Number(((Date.now() - t0) / 1000).toFixed(2));
    if (batchPlan) {
      const frames = batchPlan.shots.map((s) => {
        const saved = savedFrames.get(s.key);
        return {
          view: s.key,
          label: s.label,
          outPath: saved.outPath,
          bytes: saved.bytes,
        };
      });
      const primaryOut = batchPaths.contactSheetPath || frames[0].outPath;
      const primaryBytes = batchPaths.contactSheetPath ? contactSheetBytes : frames[0].bytes;
      return {
        data: {
          batch: true,
          batchType: batchPlan.batchType,
          outDir: batchPaths.outDir,
          outPath: primaryOut,
          bytes: primaryBytes,
          frameCount: frames.length,
          frames,
          contactSheetPath: batchPaths.contactSheetPath,
          contactSheetBytes,
          durationSec,
          quality: effective.quality,
          width: effective.width,
          height: effective.height,
          samples: effective.samples,
          resolution: effective.resolution,
          env: effective.env,
          backdrop: effective.backdrop,
          mode,
          denoise: effective.denoise,
        },
        warnings: dedupeWarnings([...warnings, ...browserWarnings]),
      };
    }

    return {
      data: {
        outPath: targetOut,
        bytes: result.bytes,
        durationSec,
        quality: effective.quality,
        width: effective.width,
        height: effective.height,
        samples: effective.samples,
        resolution: effective.resolution,
        camera: effective.camera,
        env: effective.env,
        backdrop: effective.backdrop,
        mode,
        denoise: effective.denoise,
      },
      warnings: dedupeWarnings([...warnings, ...browserWarnings]),
    };
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}
