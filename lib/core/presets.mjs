import { ERROR_CODES, LookdevError } from './errors.mjs';
import {
  hasOwn,
  ownGet,
  VALID_UV_MODES,
  VALID_BACKDROP_STYLES,
  VALID_MATERIAL_SOURCES,
  STANDARD_VIEW_NAMES,
  VIEW_PRESET_ALIASES,
  MIN_TURNTABLE_STEPS,
  MAX_TURNTABLE_STEPS,
} from './constants.mjs';

export { VALID_MATERIAL_SOURCES };

/**
 * Curated, explicit LookDev preset registry.
 * ZERO black-box name-guessing heuristics: AI agents and users pick exact preset IDs.
 */

export const QUALITY_PRESETS = Object.freeze(
  Object.assign(Object.create(null), {
    fast: Object.freeze({ width: 800, height: 600, samples: 8, denoise: true }),
    standard: Object.freeze({ width: 1280, height: 900, samples: 24, denoise: true }),
    high: Object.freeze({ width: 1920, height: 1080, samples: 64, denoise: true }),
  }),
);

/**
 * Strictly validates a material source (`procedural` | `polyhaven`) with zero silent fallback.
 */
export function normalizeMaterialSource(source = 'procedural', errorCode = ERROR_CODES.INVALID_ARGS) {
  const val = source === undefined || source === null || source === '' ? 'procedural' : String(source).trim();
  if (!VALID_MATERIAL_SOURCES.includes(val)) {
    throw new LookdevError(
      errorCode,
      `Invalid material source "${source}". Expected one of: ${VALID_MATERIAL_SOURCES.join(', ')}.`,
      { hint: `Use --source procedural or --source polyhaven.` },
    );
  }
  return val;
}

/**
 * Built-in material presets. Each preset can expand to either:
 * - `procedural` (zero external downloads, instant synthesis)
 * - `polyhaven` (CC0 scanned Diffuse + Normal + Roughness PBR maps)
 */
export const MATERIAL_PRESETS = Object.freeze(
  Object.assign(Object.create(null), {
  plaster: {
    description: 'Matte painted plaster / stucco wall',
    procedural: {
      procedural: { type: 'stucco', baseColor: [0.94, 0.91, 0.85], roughness: 0.9, bumpStrength: 2.0 },
      tileSizeMeters: 2.0,
      normalScale: 0.75,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'painted_plaster_wall',
      tileSizeMeters: 2.0,
      tint: [0.98, 0.96, 0.91],
      normalScale: 0.85,
      roughness: 0.92,
      metalness: 0.0,
    },
  },
  brick: {
    description: 'Architectural masonry / terracotta brick',
    procedural: {
      procedural: { type: 'granite', baseColor: [0.68, 0.34, 0.25], roughness: 0.88, bumpStrength: 2.6 },
      tileSizeMeters: 1.5,
      normalScale: 0.9,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'red_brick',
      tileSizeMeters: 1.5,
      tint: [0.95, 0.92, 0.90],
      normalScale: 0.9,
      roughness: 0.88,
      metalness: 0.0,
    },
  },
  concrete: {
    description: 'Poured concrete / foundation / sidewalk',
    procedural: {
      procedural: { type: 'concrete', baseColor: [0.76, 0.75, 0.72], roughness: 0.9, bumpStrength: 2.4 },
      tileSizeMeters: 2.0,
      normalScale: 0.85,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'concrete_wall_003',
      tileSizeMeters: 2.0,
      tint: [0.84, 0.83, 0.80],
      normalScale: 0.85,
      roughness: 0.91,
      metalness: 0.0,
    },
  },
  wood_plank: {
    description: 'Warm natural wood planks / deck / furniture',
    procedural: {
      procedural: { type: 'cedar_wood', baseColor: [0.72, 0.56, 0.38], roughness: 0.76, bumpStrength: 2.2 },
      tileSizeMeters: 1.5,
      normalScale: 0.8,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'wood_floor_deck',
      tileSizeMeters: 1.5,
      tint: [0.95, 0.86, 0.72],
      normalScale: 0.85,
      roughness: 0.80,
      metalness: 0.0,
    },
  },
  wood_dark: {
    description: 'Dark stained timber / trim / cabinetry',
    procedural: {
      procedural: { type: 'cedar_wood', baseColor: [0.42, 0.30, 0.20], roughness: 0.78, bumpStrength: 2.3 },
      tileSizeMeters: 1.4,
      normalScale: 0.8,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'rough_wood',
      tileSizeMeters: 1.4,
      tint: [0.68, 0.52, 0.36],
      normalScale: 0.82,
      roughness: 0.78,
      metalness: 0.0,
    },
  },
  roof_tile: {
    description: 'Glazed terracotta / slate roof tiles',
    procedural: {
      procedural: { type: 'terracotta_tile', baseColor: [0.78, 0.31, 0.22], roughness: 0.44, bumpStrength: 2.8 },
      tileSizeMeters: 1.4,
      normalScale: 0.9,
      roughness: 1.0,
      metalness: 0.03,
      clearcoat: 0.34,
      clearcoatRoughness: 0.28,
    },
    polyhaven: {
      polyhaven: 'roof_slates_03',
      tileSizeMeters: 1.4,
      tint: [0.88, 0.33, 0.24],
      normalScale: 0.9,
      roughness: 0.42,
      metalness: 0.03,
      clearcoat: 0.36,
      clearcoatRoughness: 0.26,
    },
  },
  stone: {
    description: 'Cut granite / paving stone',
    procedural: {
      procedural: { type: 'granite', baseColor: [0.70, 0.69, 0.66], roughness: 0.84, bumpStrength: 2.5 },
      tileSizeMeters: 1.4,
      normalScale: 0.85,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'granite_tile',
      tileSizeMeters: 1.4,
      tint: [0.85, 0.84, 0.81],
      normalScale: 0.85,
      roughness: 0.82,
      metalness: 0.0,
    },
  },
  grass: {
    description: 'Lawn / foliage / turf',
    procedural: {
      procedural: { type: 'grass', baseColor: [0.34, 0.50, 0.24], roughness: 0.94, bumpStrength: 2.5 },
      tileSizeMeters: 1.6,
      normalScale: 1.0,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'leafy_grass',
      tileSizeMeters: 1.6,
      tint: [0.78, 0.86, 0.64],
      normalScale: 1.0,
      roughness: 0.95,
      metalness: 0.0,
    },
  },
  gravel: {
    description: 'Clean pebbles / gravel path',
    procedural: {
      procedural: { type: 'pebbles', baseColor: [0.68, 0.66, 0.62], roughness: 0.93, bumpStrength: 3.0 },
      tileSizeMeters: 0.9,
      normalScale: 1.1,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      polyhaven: 'clean_pebbles',
      tileSizeMeters: 0.85,
      tint: [0.90, 0.88, 0.83],
      normalScale: 1.1,
      roughness: 0.94,
      metalness: 0.0,
    },
  },
  brushed_steel: {
    description: 'Machined brushed steel / aluminum / titanium (anisotropic)',
    procedural: {
      procedural: { type: 'brushed_metal', baseColor: [0.74, 0.77, 0.81], roughness: 0.28, bumpStrength: 1.4 },
      tileSizeMeters: 0.6,
      normalScale: 0.24,
      roughness: 1.0,
      metalness: 0.9,
      anisotropy: 0.35,
    },
    polyhaven: {
      polyhaven: 'metal_plate',
      useDiffuse: false,
      tileSizeMeters: 0.8,
      tint: [0.78, 0.80, 0.84],
      normalScale: 0.22,
      roughness: 0.30,
      metalness: 0.9,
      anisotropy: 0.35,
    },
  },
  anodized_aluminum: {
    description: 'Fine bead-blasted anodized aluminum housing (electronics / frames)',
    procedural: {
      procedural: { type: 'brushed_metal', baseColor: [0.76, 0.78, 0.80], roughness: 0.34, bumpStrength: 0.45 },
      tileSizeMeters: 0.5,
      normalScale: 0.12,
      roughness: 1.0,
      metalness: 0.88,
    },
    polyhaven: {
      polyhaven: 'metal_plate',
      useDiffuse: false,
      tileSizeMeters: 0.6,
      tint: [0.78, 0.80, 0.82],
      normalScale: 0.12,
      roughness: 0.34,
      metalness: 0.88,
    },
  },
  chrome: {
    description: 'Mirror-polished chrome / specular stainless steel',
    procedural: {
      tint: [0.92, 0.93, 0.95],
      roughness: 0.05,
      metalness: 1.0,
    },
    polyhaven: {
      tint: [0.92, 0.93, 0.95],
      roughness: 0.05,
      metalness: 1.0,
    },
  },
  copper: {
    description: 'Warm brushed metallic copper (anisotropic)',
    procedural: {
      procedural: { type: 'brushed_metal', baseColor: [0.86, 0.48, 0.32], roughness: 0.24, bumpStrength: 0.45 },
      tileSizeMeters: 0.5,
      normalScale: 0.08,
      roughness: 1.0,
      metalness: 0.96,
      anisotropy: 0.4,
    },
    polyhaven: {
      polyhaven: 'metal_plate',
      useDiffuse: false,
      tileSizeMeters: 0.6,
      tint: [0.88, 0.50, 0.34],
      normalScale: 0.14,
      roughness: 0.24,
      metalness: 0.96,
      anisotropy: 0.4,
    },
  },
  painted_metal: {
    description: 'Powder-coated / painted metal enclosure or frame',
    procedural: {
      procedural: { type: 'brushed_metal', baseColor: [0.30, 0.34, 0.40], roughness: 0.40, bumpStrength: 0.9 },
      tileSizeMeters: 1.0,
      normalScale: 0.16,
      roughness: 1.0,
      metalness: 0.22,
      clearcoat: 0.35,
      clearcoatRoughness: 0.22,
    },
    polyhaven: {
      polyhaven: 'metal_plate',
      useDiffuse: false,
      tileSizeMeters: 1.0,
      tint: [0.32, 0.36, 0.42],
      normalScale: 0.16,
      roughness: 0.40,
      metalness: 0.22,
      clearcoat: 0.35,
      clearcoatRoughness: 0.22,
    },
  },
  brass: {
    description: 'Polished warm brass / gold / bronze',
    procedural: {
      procedural: { type: 'brushed_metal', baseColor: [0.88, 0.70, 0.32], roughness: 0.22, bumpStrength: 1.1 },
      tileSizeMeters: 0.5,
      normalScale: 0.18,
      roughness: 1.0,
      metalness: 0.95,
    },
    polyhaven: {
      polyhaven: 'metal_plate',
      useDiffuse: false,
      tileSizeMeters: 0.5,
      tint: [0.90, 0.72, 0.34],
      normalScale: 0.16,
      roughness: 0.22,
      metalness: 0.95,
    },
  },
  ceramic: {
    description: 'Glazed ceramic / terracotta / porcelain',
    procedural: {
      procedural: { type: 'stucco', baseColor: [0.82, 0.44, 0.30], roughness: 0.32, bumpStrength: 0.7 },
      tileSizeMeters: 0.6,
      normalScale: 0.18,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.55,
      clearcoatRoughness: 0.18,
    },
    polyhaven: {
      polyhaven: 'painted_plaster_wall',
      useDiffuse: false,
      tileSizeMeters: 0.6,
      tint: [0.82, 0.44, 0.30],
      normalScale: 0.16,
      roughness: 0.34,
      metalness: 0.0,
      clearcoat: 0.55,
      clearcoatRoughness: 0.18,
    },
  },
  walnut: {
    description: 'Rich dark walnut timber / fine furniture veneer',
    procedural: {
      procedural: { type: 'cedar_wood', baseColor: [0.22, 0.12, 0.07], roughness: 0.40, bumpStrength: 1.1, planks: 3, warpStrength: 0.14, ringFreq: 10, seamWidth: 0.014, seamDepth: 0.28 },
      tileSizeMeters: 1.4,
      normalScale: 0.40,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.28,
      clearcoatRoughness: 0.26,
    },
    polyhaven: {
      polyhaven: 'american_walnut_veneer',
      tileSizeMeters: 1.2,
      tint: [0.84, 0.78, 0.74],
      normalScale: 0.55,
      roughness: 0.46,
      metalness: 0.0,
      clearcoat: 0.26,
      clearcoatRoughness: 0.28,
    },
  },
  marble: {
    description: 'Polished veined stone / architectural marble countertop',
    procedural: {
      procedural: { type: 'marble', baseColor: [0.90, 0.89, 0.87], roughness: 0.11, bumpStrength: 0.30 },
      tileSizeMeters: 1.6,
      normalScale: 0.12,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.65,
      clearcoatRoughness: 0.06,
    },
    polyhaven: {
      polyhaven: 'marble_01',
      tileSizeMeters: 1.4,
      tint: [0.94, 0.94, 0.92],
      normalScale: 0.18,
      roughness: 0.14,
      metalness: 0.0,
      clearcoat: 0.60,
      clearcoatRoughness: 0.08,
    },
  },
  leather: {
    description: 'Fine pebbled saddle leather / upholstered grips and seating',
    procedural: {
      procedural: { type: 'leather', baseColor: [0.54, 0.32, 0.19], roughness: 0.28, bumpStrength: 1.85, cells: 24 },
      tileSizeMeters: 0.28,
      normalScale: 0.78,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.16,
      clearcoatRoughness: 0.34,
    },
    polyhaven: {
      polyhaven: 'brown_leather',
      tileSizeMeters: 0.45,
      tint: [0.92, 0.88, 0.84],
      normalScale: 0.70,
      roughness: 0.54,
      metalness: 0.0,
    },
  },
  plastic_gloss: {
    description: 'Injection-molded glossy ABS / consumer product shell',
    procedural: {
      tint: [0.90, 0.91, 0.93],
      roughness: 0.18,
      metalness: 0.0,
      clearcoat: 0.85,
      clearcoatRoughness: 0.08,
    },
    polyhaven: {
      tint: [0.90, 0.91, 0.93],
      roughness: 0.18,
      metalness: 0.0,
      clearcoat: 0.85,
      clearcoatRoughness: 0.08,
    },
  },
  plastic_matte: {
    description: 'Fine matte polymer / bead-blasted 3D-printed housing',
    procedural: {
      procedural: { type: 'stucco', baseColor: [0.84, 0.85, 0.87], roughness: 0.58, bumpStrength: 0.45, weathering: 0.01 },
      tileSizeMeters: 0.35,
      normalScale: 0.12,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      tint: [0.84, 0.85, 0.87],
      roughness: 0.58,
      metalness: 0.0,
    },
  },
  rubber: {
    description: 'Matte elastomer grip / tire / protective bumper',
    procedural: {
      procedural: { type: 'stucco', baseColor: [0.16, 0.17, 0.18], roughness: 0.84, bumpStrength: 0.9, weathering: 0.02 },
      tileSizeMeters: 0.25,
      normalScale: 0.24,
      roughness: 1.0,
      metalness: 0.0,
    },
    polyhaven: {
      tint: [0.16, 0.17, 0.18],
      roughness: 0.84,
      metalness: 0.0,
    },
  },
  fabric: {
    description: 'Matte woven cloth / upholstery / canvas (with physical sheen)',
    procedural: {
      procedural: { type: 'weave', baseColor: [0.68, 0.66, 0.64], roughness: 0.90, bumpStrength: 1.6 },
      tileSizeMeters: 0.28,
      normalScale: 0.50,
      roughness: 1.0,
      metalness: 0.0,
      sheen: 0.50,
      sheenRoughness: 0.72,
      sheenColor: [0.86, 0.84, 0.82],
    },
    polyhaven: {
      polyhaven: 'cotton_jersey',
      tileSizeMeters: 0.35,
      tint: [0.86, 0.84, 0.82],
      normalScale: 0.48,
      roughness: 0.90,
      metalness: 0.0,
      sheen: 0.50,
      sheenRoughness: 0.72,
      sheenColor: [0.90, 0.88, 0.86],
    },
  },
  velvet: {
    description: 'Soft plush upholstery velvet with grazing-angle sheen',
    procedural: {
      procedural: { type: 'weave', baseColor: [0.07, 0.11, 0.22], roughness: 0.92, bumpStrength: 0.9 },
      tileSizeMeters: 0.22,
      normalScale: 0.26,
      roughness: 1.0,
      metalness: 0.0,
      sheen: 1.0,
      sheenRoughness: 0.36,
      sheenColor: [0.38, 0.54, 0.82],
    },
    polyhaven: {
      polyhaven: 'cotton_jersey',
      useDiffuse: false,
      tileSizeMeters: 0.28,
      tint: [0.07, 0.11, 0.22],
      normalScale: 0.24,
      roughness: 0.92,
      metalness: 0.0,
      sheen: 1.0,
      sheenRoughness: 0.36,
      sheenColor: [0.38, 0.54, 0.82],
    },
  },
  glass: {
    description: 'Clear optical glass (IOR 1.52, volumetric refraction)',
    procedural: {
      tint: [0.96, 0.99, 1.0],
      roughness: 0.02,
      metalness: 0.0,
      transmission: 0.98,
      ior: 1.52,
      thickness: 0.12,
      clearcoat: 1.0,
      clearcoatRoughness: 0.01,
    },
    polyhaven: {
      tint: [0.96, 0.99, 1.0],
      roughness: 0.02,
      metalness: 0.0,
      transmission: 0.98,
      ior: 1.52,
      thickness: 0.12,
      clearcoat: 1.0,
      clearcoatRoughness: 0.01,
    },
  },
  tinted_glass: {
    description: 'Thick volumetric tinted optical glass / emerald acrylic (Beer-Lambert absorption)',
    procedural: {
      tint: [0.96, 0.99, 0.98],
      roughness: 0.03,
      metalness: 0.0,
      transmission: 0.98,
      ior: 1.52,
      thickness: 0.35,
      attenuationColor: [0.36, 0.82, 0.72],
      attenuationDistance: 0.65,
      clearcoat: 1.0,
      clearcoatRoughness: 0.015,
    },
    polyhaven: {
      tint: [0.96, 0.99, 0.98],
      roughness: 0.03,
      metalness: 0.0,
      transmission: 0.98,
      ior: 1.52,
      thickness: 0.35,
      attenuationColor: [0.36, 0.82, 0.72],
      attenuationDistance: 0.65,
      clearcoat: 1.0,
      clearcoatRoughness: 0.015,
    },
  },
  frosted_glass: {
    description: 'Diffused frosted glass / shoji translucent panel',
    procedural: {
      tint: [0.92, 0.94, 0.94],
      roughness: 0.38,
      metalness: 0.0,
      transmission: 0.55,
      ior: 1.48,
      thickness: 0.02,
    },
    polyhaven: {
      tint: [0.92, 0.94, 0.94],
      roughness: 0.38,
      metalness: 0.0,
      transmission: 0.55,
      ior: 1.48,
      thickness: 0.02,
    },
  },
  emissive: {
    description: 'Warm self-illuminated emitter / lamp bulb',
    procedural: {
      tint: [1.0, 0.95, 0.84],
      roughness: 0.25,
      metalness: 0.0,
      emissive: [1.0, 0.84, 0.56],
      emissiveIntensity: 3.5,
    },
    polyhaven: {
      tint: [1.0, 0.95, 0.84],
      roughness: 0.25,
      metalness: 0.0,
      emissive: [1.0, 0.84, 0.56],
      emissiveIntensity: 3.5,
    },
  },
  }),
);

export const ENVIRONMENT_PRESETS = Object.freeze(
  Object.assign(Object.create(null), {
  studio: {
    label: 'Neutral Studio',
    description: 'Zero-download neutral soft daylight sky suited for mechanical parts and general previews',
    config: {
      proceduralSky: { sunElevationDeg: 48, sunAzimuthDeg: 35, cloudCover: 0.45, sunRadiance: 32.0, skyRadiance: 1.5 },
      intensity: 1.05,
      rotationYDeg: 0,
      backgroundBlur: 0.08,
      exposure: 1.0,
      glassMode: 'transmissive',
      indoorGlowScale: 1.0,
      sun: { enabled: true, color: [1.0, 0.98, 0.95], intensity: 1.8, direction: [0.55, 0.72, 0.42] },
    },
  },
  daylight: {
    label: 'Clear Daylight',
    description: 'Zero-download crisp afternoon outdoor sun and sky',
    config: {
      proceduralSky: { sunElevationDeg: 42, sunAzimuthDeg: 38, cloudCover: 0.30, sunRadiance: 44.0, skyRadiance: 1.35 },
      intensity: 1.05,
      rotationYDeg: 0,
      backgroundBlur: 0.015,
      exposure: 0.96,
      glassMode: 'reflective',
      indoorGlowScale: 0.2,
      sun: { enabled: true, color: [1.0, 0.95, 0.87], intensity: 2.3, direction: [0.56, 0.68, 0.48] },
    },
  },
  golden: {
    label: 'Golden Hour',
    description: 'Zero-download warm sunset sky with low directional light',
    config: {
      proceduralSky: { sunElevationDeg: 11, sunAzimuthDeg: -52, cloudCover: 0.40, sunRadiance: 50.0, skyRadiance: 1.15 },
      intensity: 1.08,
      rotationYDeg: 0,
      backgroundBlur: 0.02,
      exposure: 1.04,
      glassMode: 'transmissive',
      indoorGlowScale: 2.4,
      sun: { enabled: true, color: [1.0, 0.68, 0.36], intensity: 2.7, direction: [-0.74, 0.28, 0.61] },
    },
  },
  studio_softbox: {
    label: 'Product Softbox Studio',
    description: 'Zero-download bright neutral photography softbox dome for products and furniture',
    config: {
      proceduralStudio: { style: 'light' },
      defaultBackdropColor: [0.76, 0.78, 0.81],
      intensity: 1.0,
      rotationYDeg: 0,
      backgroundBlur: 0.04,
      exposure: 1.0,
      glassMode: 'transmissive',
      indoorGlowScale: 1.0,
      sun: { enabled: false },
    },
  },
  studio_dark: {
    label: 'Dark Rim Studio',
    description: 'Zero-download charcoal studio with crisp overhead and rim light strips',
    config: {
      proceduralStudio: { style: 'dark' },
      defaultBackdropColor: [0.20, 0.21, 0.24],
      intensity: 1.0,
      rotationYDeg: 0,
      backgroundBlur: 0.04,
      exposure: 1.0,
      glassMode: 'transmissive',
      indoorGlowScale: 1.2,
      sun: { enabled: false },
    },
  },
  photo_studio: {
    label: 'Poly Haven Soft Studio HDRI',
    description: 'CC0 scanned low-contrast photography studio HDRI (studio_small_08)',
    config: {
      polyhaven: 'studio_small_08',
      defaultBackdropColor: [0.80, 0.81, 0.83],
      intensity: 1.0,
      rotationYDeg: 0,
      backgroundBlur: 0.06,
      exposure: 1.0,
      glassMode: 'transmissive',
      indoorGlowScale: 1.0,
      sun: { enabled: false },
    },
  },
  photo_studio_dramatic: {
    label: 'Poly Haven Sculptural Studio HDRI',
    description: 'CC0 scanned medium-contrast sculptural studio HDRI (studio_small_09)',
    config: {
      polyhaven: 'studio_small_09',
      defaultBackdropColor: [0.22, 0.23, 0.25],
      intensity: 1.05,
      rotationYDeg: 0,
      backgroundBlur: 0.05,
      exposure: 1.02,
      glassMode: 'transmissive',
      indoorGlowScale: 1.2,
      sun: { enabled: false },
    },
  },
  sky_afternoon: {
    label: 'Poly Haven Afternoon HDRI',
    description: 'CC0 scanned partly-cloudy afternoon 360 HDRI sky',
    config: {
      polyhaven: 'kloofendal_48d_partly_cloudy_puresky',
      intensity: 1.12,
      rotationYDeg: 130,
      backgroundBlur: 0.015,
      exposure: 0.96,
      glassMode: 'reflective',
      indoorGlowScale: 0.1,
      sun: { enabled: true, color: [1.0, 0.95, 0.87], intensity: 2.4, direction: [0.54, 0.66, 0.52] },
    },
  },
  sky_golden: {
    label: 'Poly Haven Golden HDRI',
    description: 'CC0 scanned sunset 360 HDRI sky',
    config: {
      polyhaven: 'belfast_sunset_puresky',
      intensity: 1.22,
      rotationYDeg: 230,
      backgroundBlur: 0.02,
      exposure: 1.05,
      glassMode: 'transmissive',
      indoorGlowScale: 2.5,
      sun: { enabled: true, color: [1.0, 0.68, 0.36], intensity: 2.8, direction: [-0.75, 0.26, 0.60] },
    },
  },
  sky_dusk: {
    label: 'Poly Haven Dusk HDRI',
    description: 'CC0 scanned blue-hour twilight 360 HDRI sky',
    config: {
      polyhaven: 'evening_road_01_puresky',
      intensity: 0.65,
      rotationYDeg: 160,
      backgroundBlur: 0.03,
      exposure: 1.12,
      glassMode: 'transmissive',
      indoorGlowScale: 4.8,
      sun: { enabled: false },
    },
  },
  }),
);

export function listPresetCatalog() {
  return {
    materials: Object.entries(MATERIAL_PRESETS).map(([id, def]) => ({
      id,
      description: def.description,
      polyhavenId: def.polyhaven.polyhaven || null,
      proceduralType: def.procedural.procedural?.type || null,
    })),
    environments: Object.entries(ENVIRONMENT_PRESETS).map(([id, def]) => ({
      id,
      label: def.label,
      description: def.description,
      polyhavenId: def.config.polyhaven || null,
    })),
    qualities: QUALITY_PRESETS,
    uvModes: [...VALID_UV_MODES],
    backdropStyles: [...VALID_BACKDROP_STYLES],
    standardViews: [...STANDARD_VIEW_NAMES],
    viewAliases: Object.fromEntries(Object.entries(VIEW_PRESET_ALIASES).map(([k, v]) => [k, [...v]])),
    turntableRange: { min: MIN_TURNTABLE_STEPS, max: MAX_TURNTABLE_STEPS },
  };
}

export function resolveMaterialPreset(presetId, { source = 'procedural', overrides = {} } = {}) {
  const def = ownGet(MATERIAL_PRESETS, presetId);
  if (!def) {
    throw new LookdevError(
      ERROR_CODES.UNKNOWN_PRESET,
      `Unknown material preset "${presetId}".`,
      { hint: `Valid material presets: ${Object.keys(MATERIAL_PRESETS).join(', ')}.` },
    );
  }
  const src = normalizeMaterialSource(source, ERROR_CODES.INVALID_RECIPE);
  const base = structuredClone(def[src]);
  const merged = { ...base, ...overrides };
  delete merged.preset;
  delete merged.source;

  // If user passed a tint on a procedural preset, propagate it into the generator baseColor
  if (merged.procedural && Array.isArray(overrides.tint) && !overrides.procedural?.baseColor) {
    merged.procedural = { ...merged.procedural, baseColor: [...overrides.tint] };
    delete merged.tint;
  }
  return merged;
}

export function resolveEnvironmentPreset(presetId, { bbox = null, overrides = {} } = {}) {
  const def = ownGet(ENVIRONMENT_PRESETS, presetId);
  if (!def) {
    throw new LookdevError(
      ERROR_CODES.UNKNOWN_PRESET,
      `Unknown environment preset "${presetId}".`,
      { hint: `Valid environment presets: ${Object.keys(ENVIRONMENT_PRESETS).join(', ')}.` },
    );
  }
  const base = structuredClone(def.config);
  const center = bbox?.center || [0, 1, 0];
  const dist = Math.max(8, (bbox?.diagonal || 4) * 3.0);

  if (base.sun?.direction && !base.sun.position) {
    const [dx, dy, dz] = base.sun.direction;
    base.sun.position = [
      Number((center[0] + dx * dist).toFixed(3)),
      Number((center[1] + dy * dist).toFixed(3)),
      Number((center[2] + dz * dist).toFixed(3)),
    ];
    delete base.sun.direction;
  }

  const merged = {
    label: def.label,
    ...base,
    ...overrides,
    ...(overrides.sun ? { sun: { ...(base.sun || {}), ...overrides.sun } } : {}),
  };
  delete merged.preset;
  return merged;
}
