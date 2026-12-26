/**
 * Pure multi-view & turntable camera planning for sculta-lookdev (v1.2).
 *
 * Single source of truth for standard orthographic-angle inspection views
 * (`front`, `right`, `back`, `left`, `hero`, `top`), 360-degree turntable camera
 * rings, and collision-free batch output filename planning.
 */
import path from 'node:path';
import { ERROR_CODES, LookdevError } from './errors.mjs';
import {
  hasOwn,
  ownGet,
  STANDARD_VIEW_NAMES,
  VIEW_PRESET_ALIASES,
  MIN_TURNTABLE_STEPS,
  MAX_TURNTABLE_STEPS,
} from './constants.mjs';

const STANDARD_VIEW_SET = new Set(STANDARD_VIEW_NAMES);
const STANDARD_VIEW_SPECS = Object.freeze(
  Object.assign(Object.create(null), {
    front: { label: 'Front', azimuthDeg: 0, elevationDeg: 14, fov: 35, fStop: 11.0 },
    right: { label: 'Right', azimuthDeg: 90, elevationDeg: 14, fov: 35, fStop: 11.0 },
    back: { label: 'Back', azimuthDeg: 180, elevationDeg: 14, fov: 35, fStop: 11.0 },
    left: { label: 'Left', azimuthDeg: 270, elevationDeg: 14, fov: 35, fStop: 11.0 },
    hero: { label: 'Hero 3/4', azimuthDeg: 38, elevationDeg: 24, fov: 36, fStop: 8.0 },
    top: { label: 'Top', azimuthDeg: 0, elevationDeg: 78, fov: 36, fStop: 11.0 },
  }),
);

function r3(arr) {
  return arr.map((v) => Number(v.toFixed(3)));
}

function orbitPosition(center, dist, azimuthRad, elevationRad) {
  const horiz = dist * Math.cos(elevationRad);
  const dy = dist * Math.sin(elevationRad);
  return r3([
    center[0] + horiz * Math.sin(azimuthRad),
    center[1] + dy,
    center[2] + horiz * Math.cos(azimuthRad),
  ]);
}

/** Builds a framed camera definition for one of the 6 built-in standard view names. */
export function buildStandardViewCamera(viewName, bbox) {
  const spec = ownGet(STANDARD_VIEW_SPECS, viewName);
  if (!spec) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Unknown standard view "${viewName}". Expected one of: ${STANDARD_VIEW_NAMES.join(', ')}.`,
      { hint: `Valid standard views: ${STANDARD_VIEW_NAMES.join(', ')}.` },
    );
  }
  const center = bbox?.center || [0, 0, 0];
  const diagonal = Math.max(0.25, bbox?.diagonal || 4.0);
  const dist = Math.max(0.5, diagonal * 1.45);
  const azRad = (spec.azimuthDeg * Math.PI) / 180;
  const elRad = (spec.elevationDeg * Math.PI) / 180;
  return {
    label: spec.label,
    position: orbitPosition(center, dist, azRad, elRad),
    target: r3(center),
    fov: spec.fov,
    fStop: spec.fStop,
    focusDistance: Number(dist.toFixed(3)),
  };
}

/**
 * Generates `steps` evenly spaced 360-degree turntable cameras orbiting the model center.
 * Preserves the active camera's framing distance, elevation, and FOV when available.
 */
export function buildTurntableCameras(steps, bbox, baseCamCfg = null) {
  const n = Number(steps);
  if (!Number.isInteger(n) || n < MIN_TURNTABLE_STEPS || n > MAX_TURNTABLE_STEPS) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      `Invalid turntable step count "${steps}". Expected an integer between ${MIN_TURNTABLE_STEPS} and ${MAX_TURNTABLE_STEPS}.`,
      { hint: 'Example: --turntable 8 (renders 8 evenly spaced 360-degree views).' },
    );
  }

  const center = baseCamCfg?.target || bbox?.center || [0, 0, 0];
  const diagonal = Math.max(0.25, bbox?.diagonal || 4.0);
  const defaultDist = Math.max(0.5, diagonal * 1.45);

  let dist = defaultDist;
  let startAz = (38 * Math.PI) / 180;
  let elevation = (20 * Math.PI) / 180;

  if (Array.isArray(baseCamCfg?.position) && baseCamCfg.position.length === 3) {
    const dx = baseCamCfg.position[0] - center[0];
    const dy = baseCamCfg.position[1] - center[1];
    const dz = baseCamCfg.position[2] - center[2];
    const d = Math.hypot(dx, dy, dz);
    const h = Math.hypot(dx, dz);
    if (d > 1e-4) {
      dist = d;
      if (h > d * 0.15) {
        startAz = Math.atan2(dx, dz);
        elevation = Math.atan2(dy, h);
      }
    }
  }

  const fov = baseCamCfg?.fov ?? 36;
  const fStop = baseCamCfg?.fStop ?? 8.0;
  const cameras = {};
  const keys = [];
  const padWidth = n >= 10 ? 2 : 2;

  for (let i = 0; i < n; i++) {
    const stepDeg = Math.round((360 * i) / n);
    const az = startAz + (2 * Math.PI * i) / n;
    const key = `turntable_${String(i).padStart(padWidth, '0')}`;
    cameras[key] = {
      label: `${stepDeg}°`,
      position: orbitPosition(center, dist, az, elevation),
      target: r3(center),
      fov,
      fStop,
      focusDistance: Number(dist.toFixed(3)),
    };
    if (baseCamCfg?.znear != null) cameras[key].znear = baseCamCfg.znear;
    if (baseCamCfg?.zfar != null) cameras[key].zfar = baseCamCfg.zfar;
    keys.push(key);
  }

  return { keys, cameras };
}

/** Sanitizes a camera/view identifier into a safe single-segment filename token. */
export function sanitizeViewFileToken(name) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || 'view';
}

function parseViewsSpec(views, availableCameraKeys) {
  const rawList = Array.isArray(views)
    ? views.map((v) => String(v).trim()).filter(Boolean)
    : String(views || '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);

  if (rawList.length === 0) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      'Flag --views requires a view preset ("4", "quad", "hero4", "all") or comma-separated view/camera names.',
      { hint: `Examples: --views 4 | --views hero4 | --views front,right,back,left | --views all` },
    );
  }

  if (rawList.length === 1) {
    const lower = rawList[0].toLowerCase();
    if (lower === 'all') {
      if (availableCameraKeys.length === 0) {
        throw new LookdevError(ERROR_CODES.INVALID_ARGS, 'No cameras available for --views all.');
      }
      return [...availableCameraKeys];
    }
    const alias = ownGet(VIEW_PRESET_ALIASES, lower);
    if (alias) {
      return [...alias];
    }
  }

  return rawList;
}

/**
 * Resolves `--views`, `--turntable`, and `--contact-sheet` against a prepared session recipe.
 * Returns `null` when running in ordinary single-view mode.
 */
export function resolveBatchRenderPlan({
  views = undefined,
  turntable = undefined,
  contactSheet = false,
  sessionRecipe,
  bbox,
  baseCamKey,
}) {
  const hasViews = views !== undefined && views !== null && views !== '' && !(Array.isArray(views) && views.length === 0);
  const hasTurntable = turntable !== undefined && turntable !== null && turntable !== '';

  if (hasViews && hasTurntable) {
    throw new LookdevError(
      ERROR_CODES.INVALID_ARGS,
      'Cannot specify both --views and --turntable in the same render command.',
      { hint: 'Use either --views <spec> (e.g. 4, hero4, front,back) OR --turntable <N> (e.g. 8).' },
    );
  }

  if (!hasViews && !hasTurntable) {
    if (contactSheet) {
      throw new LookdevError(
        ERROR_CODES.INVALID_ARGS,
        'Flag --contact-sheet requires --views or --turntable.',
        { hint: 'Example: sculta-lookdev render model.glb --views 4 --contact-sheet --out quad.png' },
      );
    }
    return null;
  }

  const existingCameras = sessionRecipe?.cameras || {};
  const existingKeys = Object.keys(existingCameras);
  const extraCameras = {};
  let shotKeys;
  let batchType;

  if (hasTurntable) {
    batchType = 'turntable';
    const baseCamCfg = ownGet(existingCameras, baseCamKey) || ownGet(existingCameras, existingKeys[0]) || null;
    const ring = buildTurntableCameras(turntable, bbox, baseCamCfg);
    Object.assign(extraCameras, ring.cameras);
    shotKeys = ring.keys;
  } else {
    batchType = 'views';
    const requested = parseViewsSpec(views, existingKeys);
    const seen = new Set();
    shotKeys = [];

    for (const rawName of requested) {
      const normalizedStd = rawName.toLowerCase();
      let resolvedKey = null;
      if (hasOwn(existingCameras, rawName)) {
        resolvedKey = rawName;
      } else if (STANDARD_VIEW_SET.has(normalizedStd)) {
        resolvedKey = normalizedStd;
        if (!hasOwn(existingCameras, resolvedKey)) {
          extraCameras[resolvedKey] = buildStandardViewCamera(resolvedKey, bbox);
        }
      } else {
        throw new LookdevError(
          ERROR_CODES.INVALID_ARGS,
          `Unknown view/camera "${rawName}" in --views.`,
          {
            hint: `Use standard views (${STANDARD_VIEW_NAMES.join(', ')}), presets (4, quad, hero4, all), or model/recipe cameras (${existingKeys.join(', ') || 'none'}).`,
          },
        );
      }

      if (seen.has(resolvedKey)) {
        throw new LookdevError(
          ERROR_CODES.INVALID_ARGS,
          `Duplicate view "${resolvedKey}" in --views list.`,
          { hint: 'List each view or camera name only once.' },
        );
      }
      seen.add(resolvedKey);
      shotKeys.push(resolvedKey);
    }
  }

  const mergedCameras = { ...existingCameras, ...extraCameras };
  const shots = shotKeys.map((key) => ({
    key,
    label: mergedCameras[key]?.label || key,
    fileToken: sanitizeViewFileToken(key),
  }));

  // Ensure sanitized file tokens never collide across custom camera names
  const tokenSeen = new Set();
  for (const s of shots) {
    if (tokenSeen.has(s.fileToken)) {
      throw new LookdevError(
        ERROR_CODES.INVALID_ARGS,
        `Camera/view names collide on output filename token "${s.fileToken}".`,
        { hint: 'Use distinct alphanumeric camera/view names.' },
      );
    }
    tokenSeen.add(s.fileToken);
  }

  return {
    batchType,
    shots,
    extraCameras,
    contactSheet: Boolean(contactSheet),
  };
}

/**
 * Computes deterministic output file paths for multi-view / turntable frames and optional contact sheet.
 */
export function resolveBatchOutputPaths({
  outPath,
  workspaceRoot,
  baseName,
  batchPlan,
}) {
  const { batchType, shots, contactSheet } = batchPlan;
  const suffix = batchType === 'turntable' ? 'turntable' : 'views';

  let framePaths;
  let contactSheetPath = null;
  let outDir;

  if (!outPath) {
    outDir = path.resolve(workspaceRoot, 'dist', `${baseName}_${suffix}`);
    framePaths = Object.fromEntries(shots.map((s) => [s.key, path.join(outDir, `${s.fileToken}.png`)]));
    if (contactSheet) {
      contactSheetPath = path.join(outDir, 'contact_sheet.png');
    }
  } else {
    const absOut = path.resolve(outPath);
    const ext = path.extname(absOut).toLowerCase();
    if (ext === '.png') {
      outDir = path.dirname(absOut);
      const stem = path.basename(absOut, ext);
      framePaths = Object.fromEntries(shots.map((s) => [s.key, path.join(outDir, `${stem}_${s.fileToken}.png`)]));
      if (contactSheet) {
        contactSheetPath = absOut;
      }
    } else {
      outDir = absOut;
      framePaths = Object.fromEntries(shots.map((s) => [s.key, path.join(outDir, `${s.fileToken}.png`)]));
      if (contactSheet) {
        contactSheetPath = path.join(outDir, 'contact_sheet.png');
      }
    }
  }

  return { outDir, framePaths, contactSheetPath };
}
