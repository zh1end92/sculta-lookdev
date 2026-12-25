import path from 'node:path';
export { validateRecipe } from './recipe-validate.mjs';

/**
 * Splits a material identifier (`windowFrame`, `brick-wall`, `concrete_floor_01`)
 * into lowercase semantic tokens for unambiguous, order-safe matching.
 */
export function tokenizeMaterialName(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok && !/^\d+$/.test(tok));
}

function hasAny(tokens, vocab) {
  return tokens.some((t) => vocab.has(t));
}

function makeSurfaceSpec(source, { procedural, polyhaven, tileSizeMeters, normalScale, roughness, metalness = 0.0, tint, extra = {} }) {
  if (source === 'procedural') {
    return {
      procedural,
      tileSizeMeters: tileSizeMeters.proc ?? tileSizeMeters,
      normalScale: normalScale.proc ?? normalScale,
      roughness: 1.0, // procedural roughnessMap carries exact roughness
      metalness,
      ...extra,
    };
  }
  return {
    polyhaven: polyhaven.id ?? polyhaven,
    ...(polyhaven.useDiffuse === false ? { useDiffuse: false } : {}),
    tileSizeMeters: tileSizeMeters.ph ?? tileSizeMeters,
    tint,
    normalScale: normalScale.ph ?? normalScale,
    roughness,
    metalness,
    ...extra,
  };
}

const WOOD_SUBSTANCE = new Set([
  'wood', 'wooden', 'timber', 'plank', 'cedar', 'oak', 'pine', 'walnut', 'bamboo',
  'plywood', 'mahogany', 'teak', 'birch', 'maple', 'lumber', 'hardwood', 'softwood', 'woodgrain',
]);
const METAL_SUBSTANCE = new Set([
  'metal', 'metallic', 'steel', 'iron', 'brass', 'copper', 'gold', 'silver', 'chrome',
  'aluminum', 'aluminium', 'alu', 'titanium', 'bronze', 'alloy', 'stainless', 'galvanized', 'anodized', 'wrought',
]);
const CONCRETE_SUBSTANCE = new Set(['concrete', 'cement', 'asphalt', 'mortar']);
const STONE_SUBSTANCE = new Set(['brick', 'brickwork', 'masonry', 'stone', 'granite', 'marble', 'rock', 'limestone', 'sandstone', 'cobble', 'paving']);
const GLASS_SUBSTANCE = new Set(['glass', 'glazing', 'crystal', 'acrylic', 'plexiglass']);
const FROSTED_TOKENS = new Set(['frosted', 'shoji', 'translucent']);
const CERAMIC_SUBSTANCE = new Set(['ceramic', 'porcelain', 'clay', 'terracotta', 'pottery', 'earthenware', 'vase']);
const CLOTH_SUBSTANCE = new Set(['cloth', 'fabric', 'velvet', 'linen', 'cotton', 'wool', 'canvas', 'carpet', 'rug', 'curtain']);
const GRAVEL_SUBSTANCE = new Set(['gravel', 'pebble', 'pebbles', 'sand', 'dirt', 'soil', 'mulch']);
const GRASS_SUBSTANCE = new Set(['grass', 'lawn', 'turf', 'moss', 'foliage', 'leaf', 'leaves', 'hedge', 'bush']);
const PLASTER_SUBSTANCE = new Set(['stucco', 'plaster', 'drywall', 'gypsum']);

const ROOF_TOKENS = new Set(['roof', 'ridge', 'shingle', 'kawara', 'slate']);
const FRAME_OR_POST_TOKENS = new Set(['frame', 'mullion', 'sash', 'sill', 'post', 'pole', 'bracket', 'stand', 'housing']);
const EMISSIVE_TOKENS = new Set(['lamp', 'light', 'glow', 'neon', 'led', 'bulb', 'emissive', 'sign', 'screen', 'monitor']);
const WINDOW_FALLBACK_TOKENS = new Set(['window', 'pane', 'windshield']);
const TILE_TOKENS = new Set(['tile', 'tiles']);
const WALL_FALLBACK_TOKENS = new Set(['wall', 'facade', 'fence', 'gable', 'ceiling', 'soffit']);
const WOOD_PART_TOKENS = new Set(['floor', 'deck', 'engawa', 'door', 'shutter', 'bench', 'rafter', 'beam', 'table', 'chair', 'shelf', 'cabinet', 'trim']);
const CONCRETE_PART_TOKENS = new Set(['foundation', 'sidewalk', 'plinth', 'slab', 'road', 'pavement', 'driveway', 'walkway']);
const STONE_PART_TOKENS = new Set(['curb', 'step', 'stepping', 'hearth']);
const GRASS_PART_TOKENS = new Set(['yard', 'garden', 'ground']);
const METAL_PART_TOKENS = new Set(['truss', 'gutter', 'downspout', 'gear', 'pipe', 'rail', 'railing', 'gate', 'ac', 'mailbox', 'screw', 'bolt', 'hinge', 'handle', 'knob', 'vent', 'grille']);

// Sub-style token sets used by builders (zero duplicated regexes)
const WARM_METAL_TOKENS = new Set(['brass', 'gold', 'copper', 'bronze']);
const PAINTED_METAL_TOKENS = new Set(['post', 'pole', 'mailbox', 'ac', 'frame', 'mullion', 'sash', 'sill']);
const GLOSS_PAINTED_TOKENS = new Set(['post', 'mailbox']);
const DECK_WOOD_TOKENS = new Set(['deck', 'floor', 'engawa', 'bench']);
const CONCRETE_FLOOR_TOKENS = new Set(['sidewalk', 'road', 'asphalt', 'slab', 'floor', 'pavement', 'driveway', 'walkway']);
const GLAZED_CERAMIC_TOKENS = new Set(['ceramic', 'porcelain', 'vase']);
const FENCE_TOKENS = new Set(['fence']);
const SIGN_TOKENS = new Set(['sign']);
const SCREEN_TOKENS = new Set(['screen']);

const BUILDERS = {
  frosted_glass(mat) {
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
  glass(mat, _source, tokens) {
    const isTintedScreen = hasAny(tokens, SCREEN_TOKENS);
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
  emissive(mat, _source, tokens) {
    const em = mat.emissive || mat.baseColor || [1.0, 0.86, 0.60];
    return {
      tint: mat.baseColor,
      roughness: 0.28,
      metalness: mat.metallic > 0.2 ? mat.metallic : 0.0,
      emissive: em,
      emissiveIntensity: hasAny(tokens, SIGN_TOKENS) ? 1.6 : 3.2,
      indoorGlow: true,
    };
  },
  roof(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'terracotta_tile', baseColor: mat.baseColor, rows: 4, cols: 5, roughness: 0.40, bumpStrength: 2.4 },
      polyhaven: 'roof_slates_03',
      tileSizeMeters: { proc: 1.3, ph: 1.5 },
      normalScale: 0.85,
      roughness: 0.42,
      metalness: source === 'procedural' ? 0.03 : 0.04,
      tint: mat.baseColor,
      extra: { clearcoat: 0.36, clearcoatRoughness: 0.26 },
    });
  },
  tile(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'granite', baseColor: mat.baseColor, roughness: 0.45, bumpStrength: 1.4 },
      polyhaven: 'granite_tile',
      tileSizeMeters: { proc: 1.0, ph: 1.2 },
      normalScale: 0.55,
      roughness: 0.45,
      tint: mat.baseColor,
      extra: { clearcoat: 0.30, clearcoatRoughness: 0.24 },
    });
  },
  plaster_wall(mat, source, tokens) {
    const isFence = hasAny(tokens, FENCE_TOKENS);
    return makeSurfaceSpec(source, {
      procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: 0.92, bumpStrength: isFence ? 2.6 : 2.0, weathering: isFence ? 0.10 : 0.06 },
      polyhaven: isFence ? 'plastered_wall' : 'painted_plaster_wall',
      tileSizeMeters: { proc: 1.8, ph: 2.0 },
      normalScale: { proc: 0.85, ph: isFence ? 0.95 : 0.80 },
      roughness: 0.92,
      tint: mat.baseColor,
    });
  },
  wood(mat, source, tokens) {
    const isDeck = hasAny(tokens, DECK_WOOD_TOKENS);
    return makeSurfaceSpec(source, {
      procedural: { type: 'cedar_wood', baseColor: mat.baseColor, planks: 5, vertical: !isDeck, roughness: 0.78, bumpStrength: 2.2 },
      polyhaven: isDeck ? 'wood_floor_deck' : 'rough_wood',
      tileSizeMeters: { proc: 1.4, ph: 1.5 },
      normalScale: 0.85,
      roughness: 0.78,
      tint: mat.baseColor,
    });
  },
  concrete(mat, source, tokens) {
    const isFloor = hasAny(tokens, CONCRETE_FLOOR_TOKENS);
    return makeSurfaceSpec(source, {
      procedural: { type: 'concrete', baseColor: mat.baseColor, roughness: 0.90, bumpStrength: 2.4 },
      polyhaven: isFloor ? 'concrete_floor_02' : 'concrete_wall_003',
      tileSizeMeters: { proc: 1.8, ph: 2.0 },
      normalScale: { proc: 0.85, ph: 0.88 },
      roughness: 0.91,
      tint: mat.baseColor,
    });
  },
  stone(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'granite', baseColor: mat.baseColor, roughness: 0.82, bumpStrength: 2.4 },
      polyhaven: 'granite_tile',
      tileSizeMeters: { proc: 1.3, ph: 1.4 },
      normalScale: 0.85,
      roughness: 0.82,
      tint: mat.baseColor,
    });
  },
  gravel(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'pebbles', baseColor: mat.baseColor, bumpStrength: 3.2 },
      polyhaven: 'clean_pebbles',
      tileSizeMeters: { proc: 0.9, ph: 0.85 },
      normalScale: { proc: 1.05, ph: 1.10 },
      roughness: 0.94,
      tint: mat.baseColor,
    });
  },
  grass(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'grass', baseColor: mat.baseColor, bumpStrength: 2.8 },
      polyhaven: 'leafy_grass',
      tileSizeMeters: 1.6,
      normalScale: 1.0,
      roughness: 0.95,
      tint: mat.baseColor,
    });
  },
  metal(mat, source, tokens) {
    const isWarmMetal = hasAny(tokens, WARM_METAL_TOKENS);
    const isPainted = hasAny(tokens, PAINTED_METAL_TOKENS);
    const metalness = isWarmMetal ? 0.95 : isPainted ? Math.max(0.2, mat.metallic) : Math.max(0.75, mat.metallic);
    const roughness = Math.max(0.20, Math.min(0.45, mat.roughness || 0.34));
    return makeSurfaceSpec(source, {
      procedural: { type: 'brushed_metal', baseColor: mat.baseColor, roughness, bumpStrength: 0.7 },
      polyhaven: { id: 'metal_plate', useDiffuse: false },
      tileSizeMeters: { proc: 0.9, ph: 1.0 },
      normalScale: { proc: 0.22, ph: 0.20 },
      roughness,
      metalness,
      tint: mat.baseColor,
      extra: isPainted && hasAny(tokens, GLOSS_PAINTED_TOKENS) ? { clearcoat: 0.65, clearcoatRoughness: 0.18 } : {},
    });
  },
  ceramic_clay(mat, source, tokens) {
    const isGlazed = hasAny(tokens, GLAZED_CERAMIC_TOKENS);
    return makeSurfaceSpec(source, {
      procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: isGlazed ? 0.24 : 0.78, bumpStrength: isGlazed ? 0.4 : 1.2, weathering: 0.02 },
      polyhaven: { id: 'painted_plaster_wall', useDiffuse: false },
      tileSizeMeters: { proc: 0.8, ph: 1.0 },
      normalScale: { proc: isGlazed ? 0.15 : 0.45, ph: isGlazed ? 0.12 : 0.40 },
      roughness: isGlazed ? 0.24 : 0.78,
      tint: mat.baseColor,
      extra: isGlazed ? { clearcoat: 0.8, clearcoatRoughness: 0.12 } : {},
    });
  },
  cloth(mat, source) {
    return makeSurfaceSpec(source, {
      procedural: { type: 'stucco', baseColor: mat.baseColor, roughness: 0.92, bumpStrength: 1.6, weathering: 0.03 },
      polyhaven: 'painted_plaster_wall',
      tileSizeMeters: { proc: 0.6, ph: 0.8 },
      normalScale: { proc: 0.45, ph: 0.35 },
      roughness: 0.92,
      tint: mat.baseColor,
    });
  },
};

/**
 * Matches a material name to a physically grounded preset using 3-tier token precedence:
 *   Tier 1: Unambiguous compound / modifier overrides (frosted_glass, window_frame, lamp_post, roof_tile)
 *   Tier 2: Explicit substance tokens (concrete, stone/brick, metal, wood, glass, ceramic, cloth, gravel, grass, plaster)
 *   Tier 3: Generic architectural / functional part fallbacks (emissive, window, tile, wall, floor/door, sidewalk, hardware)
 */
export function matchMaterialPreset(matInfo, source = 'polyhaven') {
  const tokens = tokenizeMaterialName(matInfo.name);
  if (tokens.length === 0) return null;

  let presetId = null;

  // Tier 1: Specific compounds & disambiguators
  if (hasAny(tokens, FROSTED_TOKENS)) {
    presetId = 'frosted_glass';
  } else if (hasAny(tokens, FRAME_OR_POST_TOKENS)) {
    presetId = hasAny(tokens, WOOD_SUBSTANCE) ? 'wood' : hasAny(tokens, STONE_SUBSTANCE) ? 'stone' : hasAny(tokens, CONCRETE_SUBSTANCE) ? 'concrete' : 'metal';
  } else if (hasAny(tokens, ROOF_TOKENS)) {
    presetId = 'roof';
  }
  // Tier 2: Explicit material substance (always beats generic part nouns like floor/wall/door)
  else if (hasAny(tokens, CONCRETE_SUBSTANCE)) {
    presetId = 'concrete';
  } else if (hasAny(tokens, STONE_SUBSTANCE)) {
    presetId = 'stone';
  } else if (hasAny(tokens, METAL_SUBSTANCE)) {
    presetId = 'metal';
  } else if (hasAny(tokens, WOOD_SUBSTANCE)) {
    presetId = 'wood';
  } else if (hasAny(tokens, GLASS_SUBSTANCE)) {
    presetId = 'glass';
  } else if (hasAny(tokens, CERAMIC_SUBSTANCE)) {
    presetId = 'ceramic_clay';
  } else if (hasAny(tokens, CLOTH_SUBSTANCE)) {
    presetId = 'cloth';
  } else if (hasAny(tokens, GRAVEL_SUBSTANCE)) {
    presetId = 'gravel';
  } else if (hasAny(tokens, GRASS_SUBSTANCE)) {
    presetId = 'grass';
  } else if (hasAny(tokens, PLASTER_SUBSTANCE)) {
    presetId = 'plaster_wall';
  }
  // Tier 3: Generic part / functional fallbacks
  else if (hasAny(tokens, EMISSIVE_TOKENS)) {
    presetId = 'emissive';
  } else if (hasAny(tokens, WINDOW_FALLBACK_TOKENS)) {
    presetId = 'glass';
  } else if (hasAny(tokens, TILE_TOKENS)) {
    presetId = 'tile';
  } else if (hasAny(tokens, WALL_FALLBACK_TOKENS)) {
    presetId = 'plaster_wall';
  } else if (hasAny(tokens, WOOD_PART_TOKENS)) {
    presetId = 'wood';
  } else if (hasAny(tokens, CONCRETE_PART_TOKENS)) {
    presetId = 'concrete';
  } else if (hasAny(tokens, STONE_PART_TOKENS)) {
    presetId = 'stone';
  } else if (hasAny(tokens, GRASS_PART_TOKENS)) {
    presetId = 'grass';
  } else if (hasAny(tokens, METAL_PART_TOKENS)) {
    presetId = 'metal';
  }

  if (!presetId) return null;
  return { presetId, spec: BUILDERS[presetId](matInfo, source, tokens) };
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
