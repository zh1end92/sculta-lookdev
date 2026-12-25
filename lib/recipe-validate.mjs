import fs from 'node:fs';
import path from 'node:path';
import { VALID_UV_MODES, VALID_LIGHT_TYPES, resolveOidnWeightSpec } from './constants.mjs';

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);
}

/**
 * Validates a LookDev recipe JSON against schema rules (model, uvMode, environments,
 * cameras, lights, materials) and (when available) the target `.glb` material list.
 */
export function validateRecipe(recipe, { workspaceRoot, glbInspection } = {}) {
  const errors = [];
  const warnings = [];
  const unmatchedInModel = [];
  const unusedInRecipe = [];

  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    return { valid: false, errors: ['Recipe must be a JSON object'], warnings, unmatchedInModel, unusedInRecipe };
  }

  if (!recipe.model || typeof recipe.model !== 'string') {
    errors.push('Missing required string field: "model"');
  } else if (workspaceRoot && !recipe.model.startsWith('http')) {
    const rel = recipe.model.replace(/^\//, '').replace(/^\.\//, '');
    const modelPath = path.join(workspaceRoot, rel);
    if (!fs.existsSync(modelPath)) {
      errors.push(`Model file not found: ${modelPath}`);
    }
  }

  if (recipe.uvMode !== undefined && !VALID_UV_MODES.includes(recipe.uvMode)) {
    errors.push(`Invalid uvMode "${recipe.uvMode}" (expected ${VALID_UV_MODES.map((m) => `"${m}"`).join(', ')})`);
  }

  if (recipe.render?.oidnWeights !== undefined) {
    const oidnSpec = resolveOidnWeightSpec(recipe.render.oidnWeights);
    if (!oidnSpec.isKnown) {
      errors.push(
        `Invalid render.oidnWeights "${recipe.render.oidnWeights}" (expected "balanced", "small", "rt_hdr_alb_nrm.tza", or "rt_hdr_alb_nrm_small.tza")`,
      );
    }
  }

  const envKeys = Object.keys(recipe.environments || {});
  if (envKeys.length === 0) {
    errors.push('Recipe must define at least one environment in "environments"');
  } else if (recipe.defaultEnvironment && !recipe.environments[recipe.defaultEnvironment]) {
    errors.push(`defaultEnvironment "${recipe.defaultEnvironment}" not found in environments [${envKeys.join(', ')}]`);
  }

  const camKeys = Object.keys(recipe.cameras || {});
  if (camKeys.length === 0) {
    errors.push('Recipe must define at least one camera in "cameras"');
  } else {
    if (recipe.defaultCamera && !recipe.cameras[recipe.defaultCamera]) {
      errors.push(`defaultCamera "${recipe.defaultCamera}" not found in cameras [${camKeys.join(', ')}]`);
    }
    for (const [k, c] of Object.entries(recipe.cameras)) {
      if (!c || typeof c !== 'object') {
        errors.push(`Camera "${k}" must be an object`);
        continue;
      }
      if (!isVec3(c.position)) errors.push(`Camera "${k}" position must be an array of 3 finite numbers`);
      if (!isVec3(c.target)) errors.push(`Camera "${k}" target must be an array of 3 finite numbers`);
      if (c.fov !== undefined && (!isFiniteNumber(c.fov) || c.fov <= 0 || c.fov >= 180)) {
        errors.push(`Camera "${k}" fov must be a finite number in (0, 180)`);
      }
      if (c.fStop !== undefined && (!isFiniteNumber(c.fStop) || c.fStop <= 0)) {
        errors.push(`Camera "${k}" fStop must be a positive finite number`);
      }
      if (c.focusDistance !== undefined && (!isFiniteNumber(c.focusDistance) || c.focusDistance <= 0)) {
        errors.push(`Camera "${k}" focusDistance must be a positive finite number`);
      }
    }
  }

  if (recipe.lights !== undefined) {
    if (!Array.isArray(recipe.lights)) {
      errors.push('"lights" must be an array');
    } else {
      recipe.lights.forEach((light, idx) => {
        const label = `lights[${idx}]`;
        if (!light || typeof light !== 'object' || Array.isArray(light)) {
          errors.push(`${label} must be an object`);
          return;
        }
        if (!VALID_LIGHT_TYPES.includes(light.type)) {
          errors.push(`${label} has invalid type "${light.type}" (expected ${VALID_LIGHT_TYPES.map((t) => `"${t}"`).join(', ')})`);
        }
        if (light.enabled !== undefined && typeof light.enabled !== 'boolean') {
          errors.push(`${label} enabled must be a boolean`);
        }
        if (light.visibleToCameraRays !== undefined && typeof light.visibleToCameraRays !== 'boolean') {
          errors.push(`${label} visibleToCameraRays must be a boolean`);
        }
        if (light.position !== undefined && !isVec3(light.position)) {
          errors.push(`${label} position must be an array of 3 finite numbers`);
        }
        if (light.target !== undefined && !isVec3(light.target)) {
          errors.push(`${label} target must be an array of 3 finite numbers`);
        }
        if (light.color !== undefined && !isVec3(light.color)) {
          errors.push(`${label} color must be an array of 3 finite numbers`);
        }
        if (light.intensity !== undefined && (!isFiniteNumber(light.intensity) || light.intensity < 0)) {
          errors.push(`${label} intensity must be a non-negative finite number`);
        }
        if (light.distance !== undefined && (!isFiniteNumber(light.distance) || light.distance < 0)) {
          errors.push(`${label} distance must be a non-negative finite number`);
        }
        if (light.decay !== undefined && (!isFiniteNumber(light.decay) || light.decay < 0)) {
          errors.push(`${label} decay must be a non-negative finite number`);
        }
        if (light.angleDeg !== undefined && (!isFiniteNumber(light.angleDeg) || light.angleDeg <= 0 || light.angleDeg >= 180)) {
          errors.push(`${label} angleDeg must be a finite number in (0, 180)`);
        }
        if (light.penumbra !== undefined && (!isFiniteNumber(light.penumbra) || light.penumbra < 0 || light.penumbra > 1)) {
          errors.push(`${label} penumbra must be a finite number in [0, 1]`);
        }
        if (light.radius !== undefined && (!isFiniteNumber(light.radius) || light.radius < 0)) {
          errors.push(`${label} radius must be a non-negative finite number`);
        }
        if (light.type === 'rect') {
          if (light.width !== undefined && (!isFiniteNumber(light.width) || light.width <= 0)) {
            errors.push(`${label} width must be a positive finite number`);
          }
          if (light.height !== undefined && (!isFiniteNumber(light.height) || light.height <= 0)) {
            errors.push(`${label} height must be a positive finite number`);
          }
        }
      });
    }
  }

  const recipeMats = recipe.materials || {};
  for (const [mName, spec] of Object.entries(recipeMats)) {
    if (!spec || typeof spec !== 'object') {
      errors.push(`Material "${mName}" must be an object`);
      continue;
    }
    if (spec.uvMode !== undefined && !VALID_UV_MODES.includes(spec.uvMode)) {
      errors.push(`Material "${mName}" has invalid uvMode "${spec.uvMode}" (expected ${VALID_UV_MODES.map((m) => `"${m}"`).join(', ')})`);
    }
  }

  if (glbInspection) {
    const modelMatNames = new Set(glbInspection.materials.map((m) => m.name));
    const totalArea = glbInspection.materials.reduce((s, m) => s + m.area, 0) || 1;

    for (const m of glbInspection.materials) {
      if (!recipeMats[m.name]) {
        const pct = Number(((m.area / totalArea) * 100).toFixed(1));
        unmatchedInModel.push({ name: m.name, area: m.area, areaPct: pct, triangles: m.triangles });
      }
    }
    for (const name of Object.keys(recipeMats)) {
      if (!modelMatNames.has(name)) {
        unusedInRecipe.push(name);
      }
    }

    if (unmatchedInModel.length > 0) {
      warnings.push(
        `${unmatchedInModel.length} material(s) in model are not mapped in recipe and will fall back to raw GLB appearance: ${unmatchedInModel.map((x) => `${x.name} (${x.areaPct}% area)`).join(', ')}`,
      );
    }
    if (unusedInRecipe.length > 0) {
      warnings.push(
        `${unusedInRecipe.length} material(s) in recipe do not exist in model (possible typo): ${unusedInRecipe.join(', ')}`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    unmatchedInModel,
    unusedInRecipe,
  };
}
