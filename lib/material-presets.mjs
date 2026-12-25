import fs from 'node:fs';
import path from 'node:path';

/**
 * Semantic material dictionary mapping common Sculta / CAD material names
 * to physically grounded Poly Haven CC0 presets AND zero-image procedural presets.
 */
const PRESET_RULES = [
  {
    id: 'glass',
    match: /(^|_)(glass|window|glazing|screen|crystal|acrylic)($|_)/i,
    build(mat, source) {
      const isTintedScreen = /screen/i.test(mat.name);
      return {
        tint: mat.alpha < 0.99 || isTintedScreen ? mat.baseColor : [0.62, 0.74, 0.84],
        roughness: isTintedScreen ? 0.14 : 0.03,
        metalness: 0.0,
        transmission: isTintedScreen ? 0.45 : 0.52,
        ior: 1.52,
        thickness: 0.02,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        ...(isTintedScreen ? {} : { dayReflective: true, dayTint: [0.16, 0.24, 0.34], dayMetalness: 0.14 }),
      };
    },
  },
  {
    id: 'frosted_glass',
    match: /(^|_)(frosted|shoji|translucent)($|_)/i,
    build(mat) {
      return {
        tint: mat.baseColor,
        roughness: 0.42,
        metalness: 0.0,
        transmission: 0.35,
        ior: 1.48,
        emissive: [1.0, 0.86, 0.62],
        emissiveIntensity: 0.6,
        indoorGlow: true,
      };
    },
  },
  {
    id: 'emissive',
    match: /(^|_)(lamp|light|glow|sign|neon|led|bulb|emissive)($|_)/i,
    build(mat) {
      const em = mat.emissive || mat.baseColor || [1.0, 0.86, 0.60];
      return {
        tint: mat.baseColor,
        roughness: 0.28,
        metalness: mat.metallic > 0.2 ? mat.metallic : 0.0,
        emissive: em,
        emissiveIntensity: /sign/i.test(mat.name) ? 1.6 : 3.2,
        indoorGlow: true,
      };
    },
  },
  {
    id: 'roof',
    match: /(^|_)(roof|tile|ridge|shingle|kawara|slate)($|_)/i,
    build(mat, source) {
      if (source === 'procedural') {
        return {
          procedural: { type: 'terracotta_tile', baseColor: mat.baseColor, rows: 4, cols: 5, roughness: 0.40, bumpStrength: 2.4 },
          tileSizeMeters: 1.3,
          normalScale: 0.85,
          roughness: 1.0,
          metalness: 0.03,
          clearcoat: 0.36,
          clearcoatRoughness: 0.26,
        };
      }
      return {
        polyhaven: 'roof_slates_03',
        tileSizeMeters: 1.5,
        tint: mat.baseColor,
        normalScale: 0.85,
        roughness: 0.42,
        metalness: 0.04,
        clearcoat: 0.35,
        clearcoatRoughness: 0.28,
      };
    },
  },
  {
    id: 'plaster_wall',
    match: /(^|_)(wall|stucco|plaster|fence|facade|gable)($|_)/i,
    build(mat, source) {
      const isFence = /fence/i.test(mat.name);
      if (source === 'procedural') {
        return {
          procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: 0.92, bumpStrength: isFence ? 2.6 : 2.0, weathering: isFence ? 0.10 : 0.06 },
          tileSizeMeters: 1.8,
          normalScale: 0.85,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: isFence ? 'plastered_wall' : 'painted_plaster_wall',
        tileSizeMeters: 2.0,
        tint: mat.baseColor,
        normalScale: isFence ? 0.95 : 0.80,
        roughness: 0.92,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'wood',
    match: /(^|_)(wood|timber|plank|cedar|oak|door|shutter|engawa|deck|bench|floor|rafter|trim)($|_)/i,
    build(mat, source) {
      const isDeck = /deck|floor|engawa|bench/i.test(mat.name);
      if (source === 'procedural') {
        return {
          procedural: { type: 'cedar_wood', baseColor: mat.baseColor, planks: 5, vertical: !isDeck, roughness: 0.78, bumpStrength: 2.2 },
          tileSizeMeters: 1.4,
          normalScale: 0.85,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: isDeck ? 'wood_floor_deck' : 'rough_wood',
        tileSizeMeters: 1.5,
        tint: mat.baseColor,
        normalScale: 0.85,
        roughness: 0.78,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'concrete',
    match: /(^|_)(concrete|cement|foundation|sidewalk|plinth|slab|asphalt|road)($|_)/i,
    build(mat, source) {
      const isFloor = /sidewalk|road|asphalt|slab/i.test(mat.name);
      if (source === 'procedural') {
        return {
          procedural: { type: 'concrete', baseColor: mat.baseColor, roughness: 0.90, bumpStrength: 2.4 },
          tileSizeMeters: 1.8,
          normalScale: 0.85,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: isFloor ? 'concrete_floor_02' : 'concrete_wall_003',
        tileSizeMeters: 2.0,
        tint: mat.baseColor,
        normalScale: 0.88,
        roughness: 0.91,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'stone',
    match: /(^|_)(stone|granite|marble|rock|curb|step|paving|brick)($|_)/i,
    build(mat, source) {
      if (source === 'procedural') {
        return {
          procedural: { type: 'granite', baseColor: mat.baseColor, roughness: 0.82, bumpStrength: 2.4 },
          tileSizeMeters: 1.3,
          normalScale: 0.85,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: 'granite_tile',
        tileSizeMeters: 1.4,
        tint: mat.baseColor,
        normalScale: 0.85,
        roughness: 0.82,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'gravel',
    match: /(^|_)(gravel|pebble|sand|dirt|soil)($|_)/i,
    build(mat, source) {
      if (source === 'procedural') {
        return {
          procedural: { type: 'pebbles', baseColor: mat.baseColor, bumpStrength: 3.2 },
          tileSizeMeters: 0.9,
          normalScale: 1.05,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: 'clean_pebbles',
        tileSizeMeters: 0.85,
        tint: mat.baseColor,
        normalScale: 1.10,
        roughness: 0.94,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'grass',
    match: /(^|_)(yard|grass|lawn|turf|moss|garden|ground)($|_)/i,
    build(mat, source) {
      if (source === 'procedural') {
        return {
          procedural: { type: 'grass', baseColor: mat.baseColor, bumpStrength: 2.8 },
          tileSizeMeters: 1.6,
          normalScale: 1.0,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: 'leafy_grass',
        tileSizeMeters: 1.6,
        tint: mat.baseColor,
        normalScale: 1.0,
        roughness: 0.95,
        metalness: 0.0,
      };
    },
  },
  {
    id: 'metal',
    match: /(^|_)(steel|iron|metal|truss|brass|copper|gold|chrome|aluminum|alu|titanium|gutter|gear|pipe|rail|frame|ac|post|mailbox|screw|bolt)($|_)/i,
    build(mat, source) {
      const isBrass = /brass|gold|copper/i.test(mat.name);
      const isPainted = /post|mailbox|ac|frame/i.test(mat.name);
      const metalness = isBrass ? 0.95 : isPainted ? Math.max(0.2, mat.metallic) : Math.max(0.75, mat.metallic);
      const roughness = Math.max(0.20, Math.min(0.45, mat.roughness || 0.34));
      if (source === 'procedural') {
        return {
          procedural: { type: 'brushed_metal', baseColor: mat.baseColor, roughness, bumpStrength: 0.7 },
          tileSizeMeters: 0.9,
          normalScale: 0.22,
          roughness: 1.0,
          metalness,
          ...(isPainted && /post|mailbox/i.test(mat.name) ? { clearcoat: 0.65, clearcoatRoughness: 0.18 } : {}),
        };
      }
      return {
        polyhaven: 'metal_plate',
        useDiffuse: false,
        tileSizeMeters: 1.0,
        tint: mat.baseColor,
        normalScale: 0.20,
        roughness,
        metalness,
        ...(isPainted && /post|mailbox/i.test(mat.name) ? { clearcoat: 0.65, clearcoatRoughness: 0.18 } : {}),
      };
    },
  },
  {
    id: 'ceramic_clay',
    match: /(^|_)(ceramic|porcelain|vase|clay|terracotta|pottery)($|_)/i,
    build(mat, source) {
      const isGlazed = /ceramic|porcelain|vase/i.test(mat.name);
      if (source === 'procedural') {
        return {
          procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: isGlazed ? 0.24 : 0.78, bumpStrength: isGlazed ? 0.4 : 1.2, weathering: 0.02 },
          tileSizeMeters: 0.8,
          normalScale: isGlazed ? 0.15 : 0.45,
          roughness: 1.0,
          metalness: 0.0,
          ...(isGlazed ? { clearcoat: 0.8, clearcoatRoughness: 0.12 } : {}),
        };
      }
      return {
        polyhaven: 'painted_plaster_wall',
        useDiffuse: false,
        tileSizeMeters: 1.0,
        tint: mat.baseColor,
        normalScale: isGlazed ? 0.12 : 0.40,
        roughness: isGlazed ? 0.24 : 0.78,
        metalness: 0.0,
        ...(isGlazed ? { clearcoat: 0.8, clearcoatRoughness: 0.12 } : {}),
      };
    },
  },
  {
    id: 'cloth',
    match: /(^|_)(cloth|fabric|curtain|velvet|linen|carpet|rug)($|_)/i,
    build(mat, source) {
      if (source === 'procedural') {
        return {
          procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: 0.92, bumpStrength: 1.6, weathering: 0.03 },
          tileSizeMeters: 0.6,
          normalScale: 0.45,
          roughness: 1.0,
          metalness: 0.0,
        };
      }
      return {
        polyhaven: 'painted_plaster_wall',
        tileSizeMeters: 0.8,
        tint: mat.baseColor,
        normalScale: 0.35,
        roughness: 0.92,
        metalness: 0.0,
      };
    },
  },
];

export function matchMaterialPreset(matInfo, source = 'polyhaven') {
  for (const rule of PRESET_RULES) {
    if (rule.match.test(matInfo.name)) {
      return { presetId: rule.id, spec: rule.build(matInfo, source) };
    }
  }
  return null;
}

/**
 * Generates a ready-to-render LookDev recipe draft from a `.glb` inspection,
 * automatically computing camera framing, backdrop ground elevation, lighting,
 * and semantic material bindings while explicitly listing unmatched materials.
 */
export function generateRecipeFromGlb(inspection, { modelUrl, name, source = 'polyhaven', resolution = '2k' } = {}) {
  const { center, size, min, diagonal } = inspection.bbox;
  const dist = Math.max(2.0, diagonal * 1.45);
  const [cx, cy, cz] = center;

  const r3 = (arr) => arr.map((v) => Number(v.toFixed(3)));

  const environments =
    source === 'procedural'
      ? {
          afternoon: {
            label: '晴朗午后',
            proceduralSky: { sunElevationDeg: 42, sunAzimuthDeg: 38, cloudCover: 0.35, sunRadiance: 44.0, skyRadiance: 1.35 },
            intensity: 1.0,
            rotationYDeg: 0,
            backgroundBlur: 0.015,
            exposure: 0.96,
            glassMode: 'reflective',
            indoorGlowScale: 0.25,
            sun: { enabled: true, color: [1.0, 0.95, 0.87], intensity: 2.2, position: r3([cx + dist, cy + dist * 1.2, cz + dist]) },
          },
          golden: {
            label: '黄金黄昏',
            proceduralSky: { sunElevationDeg: 10, sunAzimuthDeg: -52, cloudCover: 0.42, sunRadiance: 50.0, skyRadiance: 1.15 },
            intensity: 1.05,
            rotationYDeg: 0,
            backgroundBlur: 0.02,
            exposure: 1.04,
            glassMode: 'transmissive',
            indoorGlowScale: 2.6,
            sun: { enabled: true, color: [1.0, 0.68, 0.36], intensity: 2.6, position: r3([cx - dist * 1.3, cy + dist * 0.45, cz + dist * 0.8]) },
          },
        }
      : {
          afternoon: {
            label: '晴朗午后',
            polyhaven: 'kloofendal_48d_partly_cloudy_puresky',
            resolution,
            intensity: 1.12,
            rotationYDeg: 130,
            backgroundBlur: 0.015,
            exposure: 0.96,
            glassMode: 'reflective',
            indoorGlowScale: 0.25,
            sun: { enabled: true, color: [1.0, 0.95, 0.87], intensity: 2.4, position: r3([cx + dist, cy + dist * 1.2, cz + dist]) },
          },
          golden: {
            label: '黄金黄昏',
            polyhaven: 'belfast_sunset_puresky',
            resolution,
            intensity: 1.25,
            rotationYDeg: 230,
            backgroundBlur: 0.02,
            exposure: 1.05,
            glassMode: 'transmissive',
            indoorGlowScale: 2.6,
            sun: { enabled: true, color: [1.0, 0.68, 0.36], intensity: 2.8, position: r3([cx - dist * 1.3, cy + dist * 0.45, cz + dist * 0.8]) },
          },
        };

  const cameras = {
    hero: {
      label: '斜角主图',
      position: r3([cx + dist * 0.62, cy + Math.max(size[1] * 0.32, dist * 0.22), cz + dist * 0.78]),
      target: r3([cx, cy, cz]),
      fov: 36,
      fStop: 8.0,
      focusDistance: Number(dist.toFixed(2)),
    },
    front: {
      label: '正立面',
      position: r3([cx, cy, cz + dist * 1.02]),
      target: r3([cx, cy, cz]),
      fov: 35,
      fStop: 11.0,
      focusDistance: Number((dist * 1.02).toFixed(2)),
    },
    aerial: {
      label: '高空俯瞰',
      position: r3([cx + dist * 0.72, cy + dist * 0.72, cz + dist * 0.72]),
      target: r3([cx, cy, cz]),
      fov: 38,
      fStop: 11.0,
      focusDistance: Number((dist * 1.25).toFixed(2)),
    },
  };

  const materials = {};
  const matched = [];
  const unmatched = [];

  for (const m of inspection.materials) {
    const hit = matchMaterialPreset(m, source);
    if (hit) {
      materials[m.name] = hit.spec;
      matched.push({ name: m.name, preset: hit.presetId, area: m.area, triangles: m.triangles });
    } else {
      unmatched.push({ name: m.name, area: m.area, triangles: m.triangles, baseColor: m.baseColor });
    }
  }

  const recipe = {
    name: name || path.basename(inspection.file, path.extname(inspection.file)),
    model: modelUrl,
    uvMode: inspection.allHaveUV ? 'keep' : 'auto',
    ...(source === 'polyhaven' ? { defaultTextureResolution: resolution, defaultHdriResolution: resolution } : {}),
    defaultEnvironment: 'afternoon',
    defaultCamera: 'hero',
    render: {
      maxBounces: 4,
      targetSamples: 24,
      denoise: true,
      oidnWeights: 'rt_hdr_alb_nrm.tza',
      ...(source === 'procedural' ? { proceduralSize: 512 } : {}),
      interactiveScale: 1.0,
      exposure: 1.0,
      groundBackdrop: {
        enabled: true,
        size: Number(Math.max(60, diagonal * 8).toFixed(1)),
        y: Number((min[1] - 0.002).toFixed(4)),
        color: [0.52, 0.54, 0.50],
        roughness: 0.94,
      },
    },
    environments,
    cameras,
    lights: [],
    materials,
  };

  return { recipe, matched, unmatched };
}

/**
 * Validates a recipe JSON against schema rules and (when available) the target `.glb` model,
 * returning structured `errors`, `warnings`, `unmatchedInModel`, and `unusedInRecipe`.
 */
export function validateRecipe(recipe, { workspaceRoot, glbInspection } = {}) {
  const errors = [];
  const warnings = [];
  const unmatchedInModel = [];
  const unusedInRecipe = [];

  if (!recipe || typeof recipe !== 'object') {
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

  if (recipe.uvMode && !['auto', 'box', 'keep'].includes(recipe.uvMode)) {
    errors.push(`Invalid uvMode "${recipe.uvMode}" (expected "auto", "box", or "keep")`);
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
      if (!Array.isArray(c.position) || c.position.length !== 3) errors.push(`Camera "${k}" missing 3-number position`);
      if (!Array.isArray(c.target) || c.target.length !== 3) errors.push(`Camera "${k}" missing 3-number target`);
    }
  }

  const recipeMats = recipe.materials || {};
  for (const [mName, spec] of Object.entries(recipeMats)) {
    if (spec.uvMode && !['auto', 'box', 'keep'].includes(spec.uvMode)) {
      errors.push(`Material "${mName}" has invalid uvMode "${spec.uvMode}"`);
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
