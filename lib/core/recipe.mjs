import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, WARNING_CODES, LookdevError, makeWarning } from './errors.mjs';
import {
  DEFAULT_RESOLUTION,
  VALID_RESOLUTIONS,
  normalizeResolution,
  getEffectiveResolution,
} from './cache.mjs';
import {
  hasOwn,
  ownGet,
  VALID_UV_MODES,
  VALID_BACKDROP_STYLES,
  VALID_LIGHT_TYPES,
  VALID_MODEL_LIGHTS,
  VALID_MATERIAL_SOURCES,
  VALID_MATERIAL_FIELDS,
} from './constants.mjs';
import {
  MATERIAL_PRESETS,
  ENVIRONMENT_PRESETS,
  QUALITY_PRESETS,
  normalizeMaterialSource,
  resolveMaterialPreset,
  resolveEnvironmentPreset,
} from './presets.mjs';

export {
  VALID_UV_MODES,
  VALID_BACKDROP_STYLES,
  VALID_LIGHT_TYPES,
  VALID_MODEL_LIGHTS,
  VALID_MATERIAL_FIELDS,
};
const VALID_MATERIAL_FIELD_SET = new Set(VALID_MATERIAL_FIELDS);
const VALID_STUDIO_STYLES = Object.freeze(['light', 'dark']);

export function normalizeBackdropStyle(style, errorCode = ERROR_CODES.INVALID_ARGS) {
  const val = String(style ?? '').trim().toLowerCase();
  if (!VALID_BACKDROP_STYLES.includes(val)) {
    throw new LookdevError(
      errorCode,
      `Invalid backdrop style "${style}". Expected one of: ${VALID_BACKDROP_STYLES.join(', ')}.`,
      { hint: `Use --backdrop ${VALID_BACKDROP_STYLES.join(' | ')}.` },
    );
  }
  return val;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);
}

function r3(arr) {
  return arr.map((v) => Number(v.toFixed(3)));
}

/** Auto-frames 3 balanced studio cameras around a model bounding box. */
export function autoFrameCameras(bbox) {
  const { center, size, diagonal } = bbox;
  const dist = Math.max(0.5, diagonal * 1.45);
  const [cx, cy, cz] = center;

  return {
    hero: {
      label: 'Hero 3/4',
      position: r3([cx + dist * 0.62, cy + Math.max(size[1] * 0.30, dist * 0.22), cz + dist * 0.78]),
      target: r3([cx, cy, cz]),
      fov: 36,
      fStop: 8.0,
      focusDistance: Number(dist.toFixed(3)),
    },
    front: {
      label: 'Front',
      position: r3([cx, cy, cz + dist * 1.02]),
      target: r3([cx, cy, cz]),
      fov: 35,
      fStop: 11.0,
      focusDistance: Number((dist * 1.02).toFixed(3)),
    },
    aerial: {
      label: 'Aerial',
      position: r3([cx + dist * 0.72, cy + dist * 0.72, cz + dist * 0.72]),
      target: r3([cx, cy, cz]),
      fov: 38,
      fStop: 11.0,
      focusDistance: Number((dist * 1.25).toFixed(3)),
    },
  };
}

/**
 * Parses CLI `--mat` bindings (`wall=plaster,roof_tile=roof_tile` or repeated array entries)
 * into explicit `{ [materialName]: { preset, source? } }` specs.
 */
export function parseInlineMaterials(matFlag, defaultSource = undefined) {
  const validatedSource =
    defaultSource !== undefined
      ? normalizeMaterialSource(defaultSource, ERROR_CODES.INVALID_ARGS)
      : undefined;
  if (!matFlag) return {};
  const entries = Array.isArray(matFlag) ? matFlag : [matFlag];
  const out = {};
  for (const rawEntry of entries) {
    for (const pair of String(rawEntry).split(',')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0 || eq === trimmed.length - 1) {
        throw new LookdevError(
          ERROR_CODES.INVALID_ARGS,
          `Invalid --mat binding "${trimmed}". Expected "materialName=presetId".`,
          { hint: 'Example: --mat wall=plaster,flange=brushed_steel' },
        );
      }
      const matName = trimmed.slice(0, eq).trim();
      const presetId = trimmed.slice(eq + 1).trim();
      if (!hasOwn(MATERIAL_PRESETS, presetId)) {
        throw new LookdevError(
          ERROR_CODES.UNKNOWN_PRESET,
          `Unknown material preset "${presetId}" in --mat "${trimmed}".`,
          { hint: `Valid presets: ${Object.keys(MATERIAL_PRESETS).join(', ')}.` },
        );
      }
      out[matName] = validatedSource !== undefined ? { preset: presetId, source: validatedSource } : { preset: presetId };
    }
  }
  return out;
}

/**
 * Returns the canonical list of environment keys declared by a recipe
 * (shared by both `validateRecipe` and `buildSessionRecipe`).
 */
export function getDeclaredEnvironmentKeys(recipe) {
  if (recipe?.environments && typeof recipe.environments === 'object' && !Array.isArray(recipe.environments)) {
    return Object.keys(recipe.environments);
  }
  const shorthand =
    typeof recipe?.environment === 'string' && recipe.environment.trim()
      ? recipe.environment.trim()
      : 'studio';
  return [shorthand];
}

/**
 * Builds a clean, minimal starter recipe for `sculta-lookdev init <model.glb>`.
 * Never guesses materials with fragile regexes: imports Sculta 0.5.0 cameras when present
 * and leaves untouched materials to render with their authentic Sculta PBR/textures/vertex colors.
 */
export function buildStarterRecipe(
  inspection,
  {
    modelUrl,
    name,
    environment = 'studio',
    resolution = DEFAULT_RESOLUTION,
    inlineMaterials = {},
    backdrop = undefined,
  } = {},
) {
  if (!hasOwn(ENVIRONMENT_PRESETS, environment)) {
    throw new LookdevError(
      ERROR_CODES.UNKNOWN_PRESET,
      `Unknown environment preset "${environment}".`,
      { hint: `Valid environment presets: ${Object.keys(ENVIRONMENT_PRESETS).join(', ')}.` },
    );
  }
  const normalizedResolution = normalizeResolution(resolution);
  const normalizedBackdrop =
    backdrop !== undefined && backdrop !== null && backdrop !== ''
      ? normalizeBackdropStyle(backdrop, ERROR_CODES.INVALID_ARGS)
      : undefined;

  const recipe = {
    name: name || path.basename(inspection.file, path.extname(inspection.file)),
    model: modelUrl,
    resolution: normalizedResolution,
    uvMode: inspection.allHaveUV ? 'keep' : 'auto',
    environment,
    modelLights: 'keep',
    materials: { ...inlineMaterials },
  };

  if (normalizedBackdrop && normalizedBackdrop !== 'none') {
    recipe.render = {
      groundBackdrop: {
        enabled: true,
        style: normalizedBackdrop,
      },
    };
  }

  if (inspection.cameras.length > 0) {
    recipe.defaultCamera = inspection.cameras[0].name;
  } else {
    recipe.defaultCamera = 'hero';
    recipe.cameras = {
      hero: autoFrameCameras(inspection.bbox).hero,
    };
  }

  return recipe;
}

function expandEnvironmentSpec(envValue, bbox, hasExplicitRecipeEnv = true) {
  if (typeof envValue === 'string') {
    return { ...resolveEnvironmentPreset(envValue, { bbox }), _explicitSun: hasExplicitRecipeEnv };
  }
  if (envValue && typeof envValue === 'object') {
    if (envValue.preset) {
      const expanded = resolveEnvironmentPreset(envValue.preset, { bbox, overrides: envValue });
      return { ...expanded, _explicitSun: Boolean(envValue.sun) };
    }
    return { ...structuredClone(envValue), _explicitSun: Boolean(envValue.sun) };
  }
  throw new LookdevError(ERROR_CODES.INVALID_RECIPE, 'Environment entry must be a preset name or object.');
}

/**
 * Normalizes either a JSON recipe OR a direct `.glb` invocation into ONE canonical,
 * browser-ready session recipe with expanded presets, merged Sculta 0.5.0 cameras,
 * single resolution, and clean lighting precedence.
 */
export function buildSessionRecipe({
  rawRecipe = null,
  inspection,
  modelUrl,
  envKey = '',
  camKey = '',
  inlineMaterials = {},
  materialSource = undefined,
  backdrop = undefined,
  resolutionOverride,
  quality,
  width,
  height,
  samples,
  denoise,
} = {}) {
  const isDirectGlb = !rawRecipe;
  const base = rawRecipe ? structuredClone(rawRecipe) : {
    name: path.basename(inspection.file, path.extname(inspection.file)),
    model: modelUrl,
    uvMode: inspection.allHaveUV ? 'keep' : 'auto',
    environment: 'studio',
    modelLights: 'keep',
    materials: {},
  };

  const cliMaterialSource =
    materialSource !== undefined
      ? normalizeMaterialSource(materialSource, ERROR_CODES.INVALID_ARGS)
      : undefined;
  const recipeMaterialSource =
    base.materialSource !== undefined
      ? normalizeMaterialSource(base.materialSource, ERROR_CODES.INVALID_RECIPE)
      : undefined;
  const fallbackMaterialSource = cliMaterialSource ?? recipeMaterialSource ?? 'procedural';

  const resolution = getEffectiveResolution(base, resolutionOverride);
  const qualityKey = quality || (isDirectGlb ? 'fast' : 'standard');
  const qSpec = ownGet(QUALITY_PRESETS, qualityKey);
  if (!qSpec) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Unknown quality preset "${qualityKey}". Expected one of: ${Object.keys(QUALITY_PRESETS).join(', ')}.`,
      { hint: 'Use --quality fast, --quality standard, or --quality high.' },
    );
  }

  // Expand environments: supports EITHER `recipe.environments` map OR shorthand `recipe.environment: "studio"` (mutually exclusive)
  const hasEnvMap = Boolean(base.environments && typeof base.environments === 'object' && !Array.isArray(base.environments) && Object.keys(base.environments).length > 0);
  if (rawRecipe && rawRecipe.environment !== undefined && hasEnvMap) {
    throw new LookdevError(
      ERROR_CODES.INVALID_RECIPE,
      'Recipe cannot specify both "environment" (shorthand) and "environments" (map); choose one.',
      { hint: 'Remove either "environment" or "environments" so environment selection is unambiguous.' },
    );
  }
  const environments = {};
  if (hasEnvMap) {
    for (const [k, v] of Object.entries(base.environments)) {
      environments[k] = expandEnvironmentSpec(v, inspection.bbox, Boolean(v?.sun));
    }
  } else {
    const shorthand = getDeclaredEnvironmentKeys(base)[0];
    environments[shorthand] = expandEnvironmentSpec(shorthand, inspection.bbox, false);
  }

  // Explicit CLI --env applies the selected environment's sun consistently for both direct .glb and .json recipes
  if (envKey) {
    if (!hasOwn(environments, envKey)) {
      if (hasOwn(ENVIRONMENT_PRESETS, envKey)) {
        environments[envKey] = expandEnvironmentSpec(envKey, inspection.bbox, true);
      } else {
        throw new LookdevError(
          ERROR_CODES.INVALID_ARGS,
          `Environment "${envKey}" not found in recipe and is not a built-in preset.`,
          {
            hint: `Available in recipe: [${Object.keys(environments).join(', ')}]. Built-in presets: [${Object.keys(ENVIRONMENT_PRESETS).join(', ')}].`,
          },
        );
      }
    } else {
      environments[envKey] = { ...environments[envKey], _explicitSun: true };
    }
  }

  const defaultEnvironment = envKey || base.defaultEnvironment || Object.keys(environments)[0];
  if (!hasOwn(environments, defaultEnvironment)) {
    throw new LookdevError(
      ERROR_CODES.INVALID_RECIPE,
      `defaultEnvironment "${defaultEnvironment}" not found in environments [${Object.keys(environments).join(', ')}].`,
    );
  }

  // Merge cameras with single precedence: recipe.cameras overrides model cameras > auto-frame fallback
  const cameras = {};
  for (const mc of inspection.cameras || []) {
    cameras[mc.name] = {
      label: mc.label || mc.name,
      source: 'model',
      position: mc.position,
      target: mc.target,
      up: mc.up,
      fov: mc.fov,
      znear: mc.znear,
      zfar: mc.zfar,
      fStop: mc.fStop ?? 8.0,
      focusDistance: mc.focusDistance,
    };
  }
  if (base.cameras && typeof base.cameras === 'object') {
    for (const [k, c] of Object.entries(base.cameras)) {
      cameras[k] = { ...structuredClone(c), source: 'recipe' };
    }
  }
  if (Object.keys(cameras).length === 0) {
    Object.assign(cameras, autoFrameCameras(inspection.bbox));
  }

  const defaultCamera = camKey || base.defaultCamera || Object.keys(cameras)[0];
  if (!hasOwn(cameras, defaultCamera)) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Camera "${defaultCamera}" not found.`,
      { hint: `Available cameras: [${Object.keys(cameras).join(', ')}].` },
    );
  }

  // Expand materials (recipe materials + CLI --mat overrides) with ONE unified source precedence:
  // per-material spec.source > CLI --source > recipe.materialSource > "procedural"
  const mergedRawMats = { ...(base.materials || {}), ...inlineMaterials };
  const materials = {};
  for (const [matName, rawSpec] of Object.entries(mergedRawMats)) {
    if (typeof rawSpec === 'string') {
      materials[matName] = resolveMaterialPreset(rawSpec, { source: fallbackMaterialSource });
    } else if (rawSpec && typeof rawSpec === 'object') {
      if (rawSpec.preset) {
        const src =
          rawSpec.source !== undefined
            ? normalizeMaterialSource(rawSpec.source, ERROR_CODES.INVALID_RECIPE)
            : fallbackMaterialSource;
        materials[matName] = resolveMaterialPreset(rawSpec.preset, { source: src, overrides: rawSpec });
      } else {
        materials[matName] = structuredClone(rawSpec);
      }
    }
  }

  // Effective backdrop precedence: CLI --backdrop > recipe.render.groundBackdrop > none
  let groundBackdrop = base.render?.groundBackdrop ? structuredClone(base.render.groundBackdrop) : null;
  if (backdrop !== undefined && backdrop !== null && backdrop !== '') {
    const cliBackdrop = normalizeBackdropStyle(backdrop, ERROR_CODES.INVALID_ARGS);
    if (cliBackdrop === 'none') {
      groundBackdrop = null;
    } else {
      groundBackdrop = { ...(groundBackdrop || {}), enabled: true, style: cliBackdrop };
    }
  }
  let effectiveBackdropStyle = 'none';
  if (groundBackdrop) {
    const style = groundBackdrop.style !== undefined
      ? normalizeBackdropStyle(groundBackdrop.style, ERROR_CODES.INVALID_RECIPE)
      : 'plane';
    if (groundBackdrop.enabled === false || style === 'none') {
      groundBackdrop = null;
    } else {
      const envDefaultBgColor = environments[defaultEnvironment]?.defaultBackdropColor;
      const defaultColor = style === 'cyclorama' ? (envDefaultBgColor || [0.76, 0.78, 0.81]) : [0.50, 0.52, 0.48];
      const explicitColor = Boolean(groundBackdrop.color);
      groundBackdrop = {
        ...groundBackdrop,
        enabled: true,
        style,
        color: groundBackdrop.color || defaultColor,
        _explicitColor: explicitColor,
        roughness: groundBackdrop.roughness ?? (style === 'cyclorama' ? 0.88 : 0.95),
        y: groundBackdrop.y ?? Number(((inspection.bbox?.min?.[1] ?? 0) - 0.002).toFixed(4)),
      };
      effectiveBackdropStyle = style;
    }
  }

  // Effective render settings: CLI explicit override > recipe.render > quality preset
  const renderCfg = {
    maxBounces: base.render?.maxBounces ?? 6,
    targetSamples: samples ?? base.render?.targetSamples ?? qSpec.samples,
    denoise: denoise !== undefined ? Boolean(denoise) : (base.render?.denoise ?? qSpec.denoise),
    proceduralSize: base.render?.proceduralSize ?? 512,
    interactiveScale: base.render?.interactiveScale ?? 1.0,
    exposure: base.render?.exposure ?? 1.0,
    ...(groundBackdrop ? { groundBackdrop } : {}),
  };

  // For direct .glb renders without explicit recipe samples, quality preset overrides targetSamples
  if (quality && samples === undefined) {
    renderCfg.targetSamples = qSpec.samples;
  }

  return {
    sessionRecipe: {
      name: base.name || path.basename(inspection.file, path.extname(inspection.file)),
      model: modelUrl,
      bbox: inspection.bbox,
      resolution,
      uvMode: base.uvMode || (inspection.allHaveUV ? 'keep' : 'auto'),
      modelLights: base.modelLights || 'keep',
      defaultEnvironment,
      defaultCamera,
      render: renderCfg,
      environments,
      cameras,
      lights: Array.isArray(base.lights) ? structuredClone(base.lights) : [],
      materials,
    },
    effective: {
      resolution,
      quality: qualityKey,
      width: width ?? qSpec.width,
      height: height ?? qSpec.height,
      samples: renderCfg.targetSamples,
      denoise: renderCfg.denoise,
      camera: defaultCamera,
      env: defaultEnvironment,
      backdrop: effectiveBackdropStyle,
    },
  };
}

/**
 * Strictly validates a LookDev recipe JSON against v1.0 schema and (when available) the target Sculta GLB.
 */
export function validateRecipe(recipe, { workspaceRoot, glbInspection } = {}) {
  const errors = [];
  const warnings = [];
  const unmatchedInModel = [];
  const unusedInRecipe = [];

  const pushErr = (code, message, hint = null) => {
    const e = { code, message };
    if (hint) e.hint = hint;
    errors.push(e);
  };

  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    pushErr(ERROR_CODES.INVALID_RECIPE, 'Recipe must be a JSON object.');
    return { valid: false, errors, warnings, unmatchedInModel, unusedInRecipe, unassignedParts: [] };
  }

  let modelPathInvalidOrMissing = false;
  if (!recipe.model || typeof recipe.model !== 'string' || !recipe.model.trim()) {
    pushErr(ERROR_CODES.INVALID_RECIPE, 'Missing required string field: "model".');
    modelPathInvalidOrMissing = true;
  } else if (/^https?:\/\//i.test(recipe.model.trim())) {
    pushErr(
      ERROR_CODES.INVALID_RECIPE,
      `Remote HTTP(S) model URL "${recipe.model}" is not supported.`,
      'Keep recipe.model as a local path relative to --root (e.g. "dist/model.glb").',
    );
    modelPathInvalidOrMissing = true;
  } else if (workspaceRoot) {
    const rel = recipe.model.replace(/^\//, '').replace(/^\.\//, '');
    const resolvedRoot = path.resolve(workspaceRoot);
    const modelPath = path.resolve(resolvedRoot, rel);
    const relCheck = path.relative(resolvedRoot, modelPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      pushErr(
        ERROR_CODES.PATH_OUTSIDE_ROOT,
        `Recipe model "${recipe.model}" resolves outside workspace root "${resolvedRoot}".`,
        'Keep recipe.model relative to --root (e.g. "dist/model.glb").',
      );
      modelPathInvalidOrMissing = true;
    } else if (!fs.existsSync(modelPath)) {
      pushErr(
        ERROR_CODES.FILE_NOT_FOUND,
        `Model file not found: ${modelPath}`,
        'Check recipe.model path or pass --root <workspace-dir>.',
      );
      modelPathInvalidOrMissing = true;
    }
  }

  if (recipe.resolution !== undefined) {
    const res = String(recipe.resolution).trim().toLowerCase();
    if (!VALID_RESOLUTIONS.includes(res)) {
      pushErr(
        ERROR_CODES.INVALID_RECIPE,
        `Invalid resolution "${recipe.resolution}" (expected ${VALID_RESOLUTIONS.join(', ')}).`,
      );
    }
  }

  if (recipe.uvMode !== undefined && !VALID_UV_MODES.includes(recipe.uvMode)) {
    pushErr(
      ERROR_CODES.INVALID_RECIPE,
      `Invalid uvMode "${recipe.uvMode}" (expected ${VALID_UV_MODES.join(', ')}).`,
    );
  }

  if (recipe.modelLights !== undefined && !VALID_MODEL_LIGHTS.includes(recipe.modelLights)) {
    pushErr(
      ERROR_CODES.INVALID_RECIPE,
      `Invalid modelLights "${recipe.modelLights}" (expected ${VALID_MODEL_LIGHTS.join(', ')}).`,
    );
  }

  if (recipe.materialSource !== undefined && !VALID_MATERIAL_SOURCES.includes(recipe.materialSource)) {
    pushErr(
      ERROR_CODES.INVALID_RECIPE,
      `Invalid materialSource "${recipe.materialSource}" (expected ${VALID_MATERIAL_SOURCES.join(', ')}).`,
    );
  }

  // Environments: allow shorthand `environment: "studio"` OR `environments: { ... }` (mutually exclusive)
  const hasNonEmptyEnvMap = Boolean(
    recipe.environments &&
    typeof recipe.environments === 'object' &&
    !Array.isArray(recipe.environments) &&
    Object.keys(recipe.environments).length > 0,
  );
  if (recipe.environment !== undefined && hasNonEmptyEnvMap) {
    pushErr(
      ERROR_CODES.INVALID_RECIPE,
      'Recipe cannot specify both "environment" (shorthand) and "environments" (map); choose one.',
      'Remove either "environment" or "environments" so environment selection is unambiguous.',
    );
  }
  if (recipe.environment !== undefined) {
    if (typeof recipe.environment !== 'string' || !hasOwn(ENVIRONMENT_PRESETS, recipe.environment)) {
      pushErr(
        ERROR_CODES.UNKNOWN_PRESET,
        `Unknown environment preset "${recipe.environment}".`,
        `Valid environment presets: ${Object.keys(ENVIRONMENT_PRESETS).join(', ')}.`,
      );
    }
  }

  if (recipe.environments !== undefined) {
    if (!recipe.environments || typeof recipe.environments !== 'object' || Array.isArray(recipe.environments)) {
      pushErr(ERROR_CODES.INVALID_RECIPE, '"environments" must be an object.');
    } else {
      const envKeys = Object.keys(recipe.environments);
      if (envKeys.length === 0) {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"environments" must not be empty when specified.');
      }
      for (const [k, ev] of Object.entries(recipe.environments)) {
        if (typeof ev === 'string') {
          if (!hasOwn(ENVIRONMENT_PRESETS, ev)) {
            pushErr(
              ERROR_CODES.UNKNOWN_PRESET,
              `Environment "${k}" references unknown preset "${ev}".`,
              `Valid environment presets: ${Object.keys(ENVIRONMENT_PRESETS).join(', ')}.`,
            );
          }
          continue;
        }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Environment "${k}" must be a preset string or object.`);
          continue;
        }
        if (ev.preset !== undefined && !hasOwn(ENVIRONMENT_PRESETS, ev.preset)) {
          pushErr(
            ERROR_CODES.UNKNOWN_PRESET,
            `Environment "${k}" references unknown preset "${ev.preset}".`,
            `Valid environment presets: ${Object.keys(ENVIRONMENT_PRESETS).join(', ')}.`,
          );
        }
        if (!ev.preset && !ev.polyhaven && !ev.proceduralSky && !ev.proceduralStudio) {
          pushErr(
            ERROR_CODES.INVALID_RECIPE,
            `Environment "${k}" must set "preset", "polyhaven", "proceduralSky", or "proceduralStudio".`,
          );
        }
        if (ev.proceduralStudio !== undefined) {
          if (!ev.proceduralStudio || typeof ev.proceduralStudio !== 'object' || Array.isArray(ev.proceduralStudio)) {
            pushErr(ERROR_CODES.INVALID_RECIPE, `Environment "${k}" proceduralStudio must be an object.`);
          } else if (ev.proceduralStudio.style !== undefined && !VALID_STUDIO_STYLES.includes(ev.proceduralStudio.style)) {
            pushErr(
              ERROR_CODES.INVALID_RECIPE,
              `Environment "${k}" proceduralStudio.style "${ev.proceduralStudio.style}" must be one of: ${VALID_STUDIO_STYLES.join(', ')}.`,
            );
          }
        }
      }
    }
  }

  if (recipe.defaultEnvironment !== undefined) {
    if (typeof recipe.defaultEnvironment !== 'string' || !recipe.defaultEnvironment.trim()) {
      pushErr(ERROR_CODES.INVALID_RECIPE, '"defaultEnvironment" must be a non-empty string.');
    } else {
      const declaredEnvKeys = getDeclaredEnvironmentKeys(recipe);
      if (!declaredEnvKeys.includes(recipe.defaultEnvironment)) {
        pushErr(
          ERROR_CODES.INVALID_RECIPE,
          `defaultEnvironment "${recipe.defaultEnvironment}" not found in environments [${declaredEnvKeys.join(', ')}].`,
        );
      }
    }
  }

  // Cameras: optional (falls back to Sculta 0.5.0 GLB cameras or auto-framing), strictly validated when present
  const modelCamNames = new Set((glbInspection?.cameras || []).map((c) => c.name));
  if (recipe.cameras !== undefined) {
    if (!recipe.cameras || typeof recipe.cameras !== 'object' || Array.isArray(recipe.cameras)) {
      pushErr(ERROR_CODES.INVALID_RECIPE, '"cameras" must be an object.');
    } else {
      for (const [k, c] of Object.entries(recipe.cameras)) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" must be an object.`);
          continue;
        }
        if (!isVec3(c.position)) pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" position must be [x, y, z] finite numbers.`);
        if (!isVec3(c.target)) pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" target must be [x, y, z] finite numbers.`);
        if (c.fov !== undefined && (!isFiniteNumber(c.fov) || c.fov <= 0 || c.fov >= 180)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" fov must be in (0, 180).`);
        }
        if (c.fStop !== undefined && (!isFiniteNumber(c.fStop) || c.fStop <= 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" fStop must be > 0.`);
        }
        if (c.focusDistance !== undefined && (!isFiniteNumber(c.focusDistance) || c.focusDistance <= 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Camera "${k}" focusDistance must be > 0.`);
        }
      }
    }
  }
  if (recipe.defaultCamera) {
    const inRecipe = hasOwn(recipe.cameras, recipe.defaultCamera);
    const inModel = modelCamNames.has(recipe.defaultCamera);
    const inAutoFallback = !recipe.cameras && modelCamNames.size === 0 && ['hero', 'front', 'aerial'].includes(recipe.defaultCamera);
    // Skip model-camera membership error when the model file itself could not be read (avoids misleading cascading errors)
    const canVerifyModelCameras = !modelPathInvalidOrMissing && (!workspaceRoot || Boolean(glbInspection));
    if (!inRecipe && !inModel && !inAutoFallback && canVerifyModelCameras) {
      pushErr(
        ERROR_CODES.INVALID_RECIPE,
        `defaultCamera "${recipe.defaultCamera}" not found in recipe cameras or model cameras.`,
      );
    }
  }

  // Extra lights: full-field strict validation
  if (recipe.lights !== undefined) {
    if (!Array.isArray(recipe.lights)) {
      pushErr(ERROR_CODES.INVALID_RECIPE, '"lights" must be an array.');
    } else {
      recipe.lights.forEach((light, idx) => {
        const label = `lights[${idx}]`;
        if (!light || typeof light !== 'object' || Array.isArray(light)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} must be an object.`);
          return;
        }
        if (!VALID_LIGHT_TYPES.includes(light.type)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} has invalid type "${light.type}" (expected ${VALID_LIGHT_TYPES.join(', ')}).`);
        }
        if (light.enabled !== undefined && typeof light.enabled !== 'boolean') {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} enabled must be boolean.`);
        }
        if (light.visibleToCameraRays !== undefined && typeof light.visibleToCameraRays !== 'boolean') {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} visibleToCameraRays must be boolean.`);
        }
        if (light.position !== undefined && !isVec3(light.position)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} position must be [x, y, z] finite numbers.`);
        }
        if (light.target !== undefined && !isVec3(light.target)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} target must be [x, y, z] finite numbers.`);
        }
        if (light.color !== undefined && !isVec3(light.color)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} color must be [r, g, b] finite numbers.`);
        }
        if (light.intensity !== undefined && (!isFiniteNumber(light.intensity) || light.intensity < 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} intensity must be >= 0.`);
        }
        if (light.distance !== undefined && (!isFiniteNumber(light.distance) || light.distance < 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} distance must be >= 0.`);
        }
        if (light.decay !== undefined && (!isFiniteNumber(light.decay) || light.decay < 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} decay must be >= 0.`);
        }
        if (light.angleDeg !== undefined && (!isFiniteNumber(light.angleDeg) || light.angleDeg <= 0 || light.angleDeg >= 180)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} angleDeg must be in (0, 180).`);
        }
        if (light.penumbra !== undefined && (!isFiniteNumber(light.penumbra) || light.penumbra < 0 || light.penumbra > 1)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} penumbra must be in [0, 1].`);
        }
        if (light.radius !== undefined && (!isFiniteNumber(light.radius) || light.radius < 0)) {
          pushErr(ERROR_CODES.INVALID_RECIPE, `${label} radius must be >= 0.`);
        }
        if (light.type === 'rect') {
          if (light.width !== undefined && (!isFiniteNumber(light.width) || light.width <= 0)) {
            pushErr(ERROR_CODES.INVALID_RECIPE, `${label} width must be > 0.`);
          }
          if (light.height !== undefined && (!isFiniteNumber(light.height) || light.height <= 0)) {
            pushErr(ERROR_CODES.INVALID_RECIPE, `${label} height must be > 0.`);
          }
        }
      });
    }
  }

  // Render backdrop validation
  if (recipe.render?.groundBackdrop !== undefined) {
    const bg = recipe.render.groundBackdrop;
    if (!bg || typeof bg !== 'object' || Array.isArray(bg)) {
      pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop" must be an object.');
    } else {
      if (bg.enabled !== undefined && typeof bg.enabled !== 'boolean') {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop.enabled" must be boolean.');
      }
      if (bg.style !== undefined && !VALID_BACKDROP_STYLES.includes(bg.style)) {
        pushErr(
          ERROR_CODES.INVALID_RECIPE,
          `Invalid render.groundBackdrop.style "${bg.style}" (expected ${VALID_BACKDROP_STYLES.join(', ')}).`,
        );
      }
      if (bg.size !== undefined && (!isFiniteNumber(bg.size) || bg.size <= 0)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop.size" must be a finite number > 0.');
      }
      if (bg.y !== undefined && !isFiniteNumber(bg.y)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop.y" must be a finite number.');
      }
      if (bg.roughness !== undefined && (!isFiniteNumber(bg.roughness) || bg.roughness < 0 || bg.roughness > 1)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop.roughness" must be a finite number in [0, 1].');
      }
      if (bg.color !== undefined && !isVec3(bg.color)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, '"render.groundBackdrop.color" must be [r, g, b] finite numbers.');
      }
    }
  }

  // Materials
  const recipeMats = recipe.materials || {};
  if (typeof recipeMats !== 'object' || Array.isArray(recipeMats)) {
    pushErr(ERROR_CODES.INVALID_RECIPE, '"materials" must be an object.');
  } else {
    for (const [mName, spec] of Object.entries(recipeMats)) {
      if (typeof spec === 'string') {
        if (!hasOwn(MATERIAL_PRESETS, spec)) {
          pushErr(
            ERROR_CODES.UNKNOWN_PRESET,
            `Material "${mName}" references unknown preset "${spec}".`,
            `Run \`sculta-lookdev presets --json\` to list valid presets.`,
          );
        }
        continue;
      }
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" must be a preset string or object.`);
        continue;
      }
      for (const key of Object.keys(spec)) {
        if (!VALID_MATERIAL_FIELD_SET.has(key)) {
          pushErr(
            ERROR_CODES.INVALID_RECIPE,
            `Material "${mName}" has unknown field "${key}".`,
            `Allowed material fields: ${VALID_MATERIAL_FIELDS.join(', ')}.`,
          );
        }
      }
      if (spec.preset !== undefined && !hasOwn(MATERIAL_PRESETS, spec.preset)) {
        pushErr(
          ERROR_CODES.UNKNOWN_PRESET,
          `Material "${mName}" references unknown preset "${spec.preset}".`,
          `Valid presets: ${Object.keys(MATERIAL_PRESETS).join(', ')}.`,
        );
      }
      if (spec.source !== undefined && !VALID_MATERIAL_SOURCES.includes(spec.source)) {
        pushErr(
          ERROR_CODES.INVALID_RECIPE,
          `Material "${mName}" has invalid source "${spec.source}" (expected ${VALID_MATERIAL_SOURCES.join(', ')}).`,
        );
      }
      if (spec.uvMode !== undefined && !VALID_UV_MODES.includes(spec.uvMode)) {
        pushErr(
          ERROR_CODES.INVALID_RECIPE,
          `Material "${mName}" has invalid uvMode "${spec.uvMode}" (expected ${VALID_UV_MODES.join(', ')}).`,
        );
      }
      for (const colorField of ['tint', 'emissive', 'dayTint', 'sheenColor', 'attenuationColor']) {
        if (spec[colorField] !== undefined && !isVec3(spec[colorField])) {
          pushErr(
            ERROR_CODES.INVALID_RECIPE,
            `Material "${mName}" field "${colorField}" must be [r, g, b] finite numbers.`,
          );
        }
      }
      for (const unitField of ['roughness', 'metalness', 'transmission', 'clearcoat', 'clearcoatRoughness', 'dayMetalness', 'sheen', 'sheenRoughness', 'anisotropy']) {
        if (spec[unitField] !== undefined && (!isFiniteNumber(spec[unitField]) || spec[unitField] < 0 || spec[unitField] > 1)) {
          pushErr(
            ERROR_CODES.INVALID_RECIPE,
            `Material "${mName}" field "${unitField}" must be a finite number in [0, 1].`,
          );
        }
      }
      if (spec.ior !== undefined && (!isFiniteNumber(spec.ior) || spec.ior < 1)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "ior" must be a finite number >= 1.`);
      }
      if (spec.attenuationDistance !== undefined && (!isFiniteNumber(spec.attenuationDistance) || spec.attenuationDistance <= 0)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "attenuationDistance" must be a finite number > 0.`);
      }
      if (spec.anisotropyRotation !== undefined && !isFiniteNumber(spec.anisotropyRotation)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "anisotropyRotation" must be a finite number.`);
      }
      for (const nonNegField of ['thickness', 'emissiveIntensity', 'normalScale']) {
        if (spec[nonNegField] !== undefined && (!isFiniteNumber(spec[nonNegField]) || spec[nonNegField] < 0)) {
          pushErr(
            ERROR_CODES.INVALID_RECIPE,
            `Material "${mName}" field "${nonNegField}" must be a finite number >= 0.`,
          );
        }
      }
      if (spec.tileSizeMeters !== undefined && (!isFiniteNumber(spec.tileSizeMeters) || spec.tileSizeMeters <= 0)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "tileSizeMeters" must be a finite number > 0.`);
      }
      if (spec.uvRotateDeg !== undefined && !isFiniteNumber(spec.uvRotateDeg)) {
        pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "uvRotateDeg" must be a finite number.`);
      }
      for (const boolField of ['vertexColors', 'useDiffuse', 'useNormal', 'useRoughness', 'preserveEmbeddedMap', 'indoorGlow', 'dayReflective']) {
        if (spec[boolField] !== undefined && typeof spec[boolField] !== 'boolean') {
          pushErr(ERROR_CODES.INVALID_RECIPE, `Material "${mName}" field "${boolField}" must be boolean.`);
        }
      }
    }
  }

  // Model cross-check (delegated to shared coverage helper)
  const coverage = glbInspection
    ? checkModelMaterialCoverage(glbInspection, recipeMats, { warnUnmatchedWhenEmpty: true })
    : { warnings: [], unmatchedInModel: [], unusedInRecipe: [], unassignedParts: [] };
  warnings.push(...coverage.warnings);
  unmatchedInModel.push(...coverage.unmatchedInModel);
  unusedInRecipe.push(...coverage.unusedInRecipe);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    unmatchedInModel,
    unusedInRecipe,
    unassignedParts: coverage.unassignedParts,
  };
}

/**
 * Computes canonical model-vs-binding coverage warnings ONCE against the final effective materials map
 * (shared by `validateRecipe` and `prepareSession` after merging recipe materials + CLI `--mat`).
 */
export function checkModelMaterialCoverage(
  glbInspection,
  effectiveMaterials = {},
  { warnUnmatchedWhenEmpty = false } = {},
) {
  const warnings = [...(glbInspection?.warnings || [])];
  const unmatchedInModel = [];
  const unusedInRecipe = [];
  const unassignedParts = glbInspection?.unassignedParts || [];

  const matKeys = Object.keys(effectiveMaterials || {});
  const modelMatNames = new Set((glbInspection?.materials || []).map((m) => m.name));
  for (const m of glbInspection?.materials || []) {
    if (!hasOwn(effectiveMaterials, m.name)) {
      unmatchedInModel.push({ name: m.name, area: m.area, areaPct: m.areaPct, triangles: m.triangles });
    }
  }
  for (const name of matKeys) {
    if (!modelMatNames.has(name)) {
      unusedInRecipe.push(name);
    }
  }

  if (unmatchedInModel.length > 0 && (warnUnmatchedWhenEmpty || matKeys.length > 0)) {
    warnings.push(
      makeWarning(
        WARNING_CODES.UNMATCHED_MATERIAL,
        `${unmatchedInModel.length} model material(s) are not overridden and will keep their native Sculta appearance: ${unmatchedInModel.map((x) => `${x.name} (${x.areaPct}%)`).join(', ')}.`,
        'Add entries under "materials" (or pass --mat name=preset) only for materials you want to override.',
      ),
    );
  }
  if (unusedInRecipe.length > 0) {
    warnings.push(
      makeWarning(
        WARNING_CODES.UNUSED_RECIPE_MATERIAL,
        `${unusedInRecipe.length} bound material(s) do not exist in model: ${unusedInRecipe.join(', ')}.`,
        'Run `sculta-lookdev inspect <model.glb> --json` to check exact Sculta material names.',
      ),
    );
  }
  if (unassignedParts.length > 0) {
    warnings.push(
      makeWarning(
        WARNING_CODES.UNASSIGNED_PART,
        `${unassignedParts.length} part(s) have no Sculta mat(...) and will render with native appearance: ${unassignedParts.map((p) => p.partName).join(', ')}.`,
        'Add `| mat("<name>", ...)` in your Sculta script if you want to bind LookDev presets to these parts.',
      ),
    );
  }

  return { warnings, unmatchedInModel, unusedInRecipe, unassignedParts };
}
