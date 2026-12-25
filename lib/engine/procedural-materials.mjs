/**
 * Pure-Code Procedural PBR Material Warehouse for sculta-lookdev.
 *
 * Generates seamless tileable Albedo (sRGB), Tangent-Space Normal (OpenGL),
 * and Roughness DataTextures entirely from deterministic mathematical formulas
 * — zero external image assets required.
 */

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function hash2(ix, iy, seed) {
  let n = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function mod(a, m) {
  return ((a % m) + m) % m;
}

/** Periodic seamless 2D value noise over integer period `period`. */
function tileNoise(u, v, period, seed) {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const x0 = mod(ix, period);
  const x1 = mod(ix + 1, period);
  const y0 = mod(iy, period);
  const y1 = mod(iy + 1, period);

  const v00 = hash2(x0, y0, seed);
  const v10 = hash2(x1, y0, seed);
  const v01 = hash2(x0, y1, seed);
  const v11 = hash2(x1, y1, seed);

  return lerp(lerp(v00, v10, sx), lerp(v01, v11, sx), sy);
}

/** Seamless periodic multi-octave fBm in [0, 1]. */
function tileFbm(u, v, basePeriod, octaves, seed, persistence = 0.52) {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let p = basePeriod;
  for (let o = 0; o < octaves; o++) {
    sum += tileNoise(u, v, p, seed + o * 101) * amp;
    norm += amp;
    amp *= persistence;
    p *= 2;
  }
  return sum / norm;
}

/** Seamless periodic Worley / Voronoi cell distance (F1, F2, cellId). */
function tileVoronoi(u, v, cells, seed, jitter = 0.85) {
  const x = u * cells;
  const y = v * cells;
  const ix = Math.floor(x);
  const iy = Math.floor(y);

  let d1 = 1e9;
  let d2 = 1e9;
  let id1 = 0;

  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx;
      const cy = iy + dy;
      const wx = mod(cx, cells);
      const wy = mod(cy, cells);
      const ox = 0.5 + (hash2(wx, wy, seed) - 0.5) * jitter;
      const oy = 0.5 + (hash2(wx, wy, seed + 57) - 0.5) * jitter;
      const rx = cx + ox - x;
      const ry = cy + oy - y;
      const d = Math.hypot(rx, ry);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        id1 = hash2(wx, wy, seed + 131);
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  return { f1: d1, f2: d2, edge: d2 - d1, id: id1 };
}

/** Converts a Float32Array height field [0..1] into a seamless OpenGL tangent-space Normal RGBA8 buffer. */
function heightToNormalRgba(height, size, strength) {
  const out = new Uint8Array(size * size * 4);
  const at = (x, y) => height[mod(y, size) * size + mod(x, size)];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 3x3 Sobel filter for crisp, artifact-free normal estimation
      const tl = at(x - 1, y - 1), tc = at(x, y - 1), tr = at(x + 1, y - 1);
      const ml = at(x - 1, y),                        mr = at(x + 1, y);
      const bl = at(x - 1, y + 1), bc = at(x, y + 1), br = at(x + 1, y + 1);

      const dx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const dy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);

      let nx = -dx * strength;
      let ny = dy * strength;
      let nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;

      const idx = (y * size + x) * 4;
      out[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      out[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function makeDataTexture(THREE, rgba, size, isSRGB) {
  const tex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Built-in formula library: each generator fills `albedo` (RGBA8 sRGB),
 * `roughness` (RGBA8 linear), and `height` (Float32 [0..1]) for pixel (u, v).
 */
const GENERATORS = {
  /** Japanese trowel-applied exterior stucco plaster (灰泥外墙 / 围墙抹灰) */
  stucco(u, v, p) {
    const seed = p.seed ?? 11;
    const wx = tileFbm(u, v, 4, 3, seed + 1) * 0.08;
    const wy = tileFbm(u, v, 4, 3, seed + 9) * 0.08;
    const trowel = tileFbm(u + wx, v + wy, 6, 4, seed + 21, 0.55);
    const fineGrit = tileFbm(u, v, 48, 3, seed + 51, 0.62);
    const microSand = tileNoise(u, v, 128, seed + 89);
    const streak = tileFbm(u * 2, v * 0.5, 4, 3, seed + 123);

    const h = clamp01(trowel * 0.42 + fineGrit * 0.40 + microSand * 0.18);
    const tone = 0.87 + trowel * 0.11 + (fineGrit - 0.5) * 0.08 - streak * (p.weathering ?? 0.06);
    const [r, g, b] = p.baseColor || [0.96, 0.93, 0.85];
    const rough = clamp01((p.roughness ?? 0.90) + (0.5 - fineGrit) * 0.10);
    return {
      r: clamp01(r * tone),
      g: clamp01(g * tone),
      b: clamp01(b * tone * (0.985 + trowel * 0.02)),
      rough,
      height: h,
    };
  },

  /** Japanese glazed terracotta ceramic roof tile (釉面红瓦) */
  terracotta_tile(u, v, p) {
    const seed = p.seed ?? 37;
    const rows = p.rows ?? 4;
    const cols = p.cols ?? 4;
    const rv = v * rows;
    const cu = u * cols;
    const rowIdx = Math.floor(rv);
    const colIdx = Math.floor(cu);
    const fv = rv - rowIdx;

    // Horizontal overlapping shingle lip groove
    const lapGroove = smoothstep(0.0, 0.07, fv) * (1 - 0.12 * smoothstep(0.92, 1.0, fv));
    const tileHash = hash2(mod(colIdx, cols), mod(rowIdx, rows), seed);
    const mineral = tileFbm(u, v, 12, 4, seed + 17, 0.56);
    const speckle = tileNoise(u, v, 96, seed + 61);
    const dirtAtSeam = 1.0 - (1.0 - smoothstep(0.0, 0.18, fv)) * 0.24;

    const kilnVar = 0.86 + tileHash * 0.22;
    const tone = kilnVar * (0.88 + mineral * 0.18 + (speckle - 0.5) * 0.06) * dirtAtSeam;
    const [r, g, b] = p.baseColor || [0.76, 0.27, 0.19];

    const h = clamp01(lapGroove * 0.72 + fv * 0.14 + mineral * 0.10 + speckle * 0.04);
    const rough = clamp01((p.roughness ?? 0.38) + (1 - dirtAtSeam) * 0.25 + (mineral - 0.5) * 0.16);
    return {
      r: clamp01(r * tone),
      g: clamp01(g * tone * (0.94 + tileHash * 0.10)),
      b: clamp01(b * tone * (0.92 + mineral * 0.12)),
      rough,
      height: h,
    };
  },

  /** Japanese cedar / hinoki timber planks (杉木板 / 木门 / 户袋) */
  cedar_wood(u, v, p) {
    const seed = p.seed ?? 73;
    const planks = p.planks ?? 5;
    const vertical = p.vertical !== false;
    const pu = vertical ? u : v;
    const pv = vertical ? v : u;

    const pCoord = pu * planks;
    const pIdx = Math.floor(pCoord);
    const fPlank = pCoord - pIdx;
    const plankHash = hash2(mod(pIdx, planks), 0, seed);

    // Subtle plank gap groove
    const gapW = p.seamWidth ?? 0.032;
    const seam = gapW > 0 ? smoothstep(0.0, gapW, fPlank) * smoothstep(1.0, 1.0 - gapW, fPlank) : 1.0;

    // Warped anisotropic wood growth rings + fine fibers
    const warpAmt = p.warpStrength ?? 0.35;
    const ringFreq = p.ringFreq ?? 14;
    const warp = tileFbm(pu, pv, 4, 3, seed + 19) * warpAmt;
    const ringVal = Math.sin((pu * ringFreq + warp * 8 + plankHash * 6.28) * Math.PI * 2) * 0.5 + 0.5;
    const ringSharp = Math.pow(ringVal, 1.6);
    const fibers = tileFbm(pu * 4, pv * 0.5, 16, 3, seed + 47, 0.6);
    const fineFiber = tileNoise(pu * 2, pv, 128, seed + 83);

    const grain = ringSharp * 0.52 + fibers * 0.36 + fineFiber * 0.12;
    const plankTone = 0.88 + plankHash * 0.22;
    const [r, g, b] = p.baseColor || [0.76, 0.55, 0.36];
    const seamDark = p.seamDepth ?? 0.45;
    const darkFactor = (0.66 + grain * 0.40) * plankTone * ((1 - seamDark) + seamDark * seam);

    const h = clamp01(seam * (0.55 + grain * 0.35 + fineFiber * 0.10));
    const rough = clamp01((p.roughness ?? 0.76) + (0.5 - grain) * 0.14 + (1 - seam) * 0.12);
    return {
      r: clamp01(r * darkFactor),
      g: clamp01(g * darkFactor * (0.95 + grain * 0.07)),
      b: clamp01(b * darkFactor * (0.90 + grain * 0.10)),
      rough,
      height: h,
    };
  },

  /** Weathered cast concrete / sidewalk (风化混凝土 / 人行道 / 地基) */
  concrete(u, v, p) {
    const seed = p.seed ?? 109;
    const mottle = tileFbm(u, v, 4, 4, seed + 3, 0.55);
    const grit = tileFbm(u, v, 24, 4, seed + 29, 0.58);
    const pits = tileVoronoi(u, v, 22, seed + 67, 0.9);
    const airPit = smoothstep(0.06, 0.16, pits.f1);
    const stain = tileFbm(u, v, 3, 3, seed + 101);

    const [r, g, b] = p.baseColor || [0.68, 0.67, 0.64];
    const tone = (0.78 + mottle * 0.24 + (grit - 0.5) * 0.14) * (0.82 + 0.18 * airPit) * (0.90 + stain * 0.14);
    const h = clamp01((mottle * 0.35 + grit * 0.45 + 0.20) * (0.65 + 0.35 * airPit));
    const rough = clamp01((p.roughness ?? 0.90) + (0.5 - mottle) * 0.12 + (1 - airPit) * 0.08);
    return {
      r: clamp01(r * tone * (0.98 + stain * 0.04)),
      g: clamp01(g * tone),
      b: clamp01(b * tone * (1.0 - stain * 0.04)),
      rough,
      height: h,
    };
  },

  /** Natural speckled granite stone (花岗岩石材 / 踏脚石 / 压顶砖) */
  granite(u, v, p) {
    const seed = p.seed ?? 149;
    const coarse = tileFbm(u, v, 6, 3, seed + 5);
    const c1 = tileVoronoi(u, v, 36, seed + 19, 0.95);
    const c2 = tileVoronoi(u, v, 72, seed + 53, 0.95);

    // Quartz (bright), feldspar (mid), biotite mica (dark flecks)
    const mineral = c1.id < 0.22 ? 0.62 : c1.id > 0.78 ? 1.14 : 0.92;
    const micro = c2.id < 0.25 ? 0.72 : c2.id > 0.80 ? 1.10 : 0.96;
    const tone = (0.86 + coarse * 0.16) * (mineral * 0.65 + micro * 0.35);

    const [r, g, b] = p.baseColor || [0.64, 0.63, 0.60];
    const h = clamp01(coarse * 0.45 + (1 - clamp01(c1.f1)) * 0.35 + (1 - clamp01(c2.f1)) * 0.20);
    const rough = clamp01((p.roughness ?? 0.80) + (mineral < 0.7 ? -0.10 : 0.06));
    return {
      r: clamp01(r * tone),
      g: clamp01(g * tone),
      b: clamp01(b * tone),
      rough,
      height: h,
    };
  },

  /** Japanese garden river pebbles / gravel (庭院砂砾石子) */
  pebbles(u, v, p) {
    const seed = p.seed ?? 193;
    const big = tileVoronoi(u, v, 14, seed + 7, 0.88);
    const small = tileVoronoi(u, v, 28, seed + 41, 0.92);
    const sand = tileFbm(u, v, 48, 3, seed + 83);

    const dome1 = smoothstep(0.0, 0.16, big.edge) * Math.sqrt(clamp01(1 - big.f1 * big.f1 * 1.6));
    const dome2 = smoothstep(0.0, 0.14, small.edge) * Math.sqrt(clamp01(1 - small.f1 * small.f1 * 1.8));
    const useBig = dome1 >= dome2 * 0.78;
    const h = clamp01(useBig ? 0.25 + dome1 * 0.75 : 0.15 + dome2 * 0.65 + sand * 0.12);
    const stoneId = useBig ? big.id : small.id;
    const inGap = h < 0.30;

    const [r, g, b] = p.baseColor || [0.74, 0.72, 0.67];
    const stoneTone = inGap ? 0.42 + sand * 0.18 : 0.72 + stoneId * 0.42;
    const warmShift = (stoneId - 0.5) * 0.08;
    return {
      r: clamp01(r * stoneTone * (1 + warmShift)),
      g: clamp01(g * stoneTone),
      b: clamp01(b * stoneTone * (1 - warmShift)),
      rough: clamp01(inGap ? 0.98 : 0.78 + sand * 0.16),
      height: h,
    };
  },

  /** Organic garden lawn grass & moss (庭院草坪) */
  grass(u, v, p) {
    const seed = p.seed ?? 227;
    const patch = tileFbm(u, v, 4, 4, seed + 11, 0.55);
    const tuft = tileVoronoi(u, v, 26, seed + 37, 0.95);
    // Anisotropic directional grass-blade micro-variation
    const b1 = tileFbm(u * 2, v * 0.4, 32, 3, seed + 61);
    const b2 = tileFbm(u * 0.4, v * 2, 32, 3, seed + 97);
    const blades = Math.max(b1, b2);

    const [r, g, b] = p.baseColor || [0.40, 0.50, 0.28];
    const dryMix = smoothstep(0.55, 0.85, patch) * 0.28;
    const shade = 0.68 + blades * 0.44 + (tuft.id - 0.5) * 0.18;
    const h = clamp01(blades * 0.65 + (1 - clamp01(tuft.f1)) * 0.35);
    return {
      r: clamp01((r * (1 - dryMix) + 0.58 * dryMix) * shade),
      g: clamp01((g * (1 - dryMix) + 0.52 * dryMix) * shade),
      b: clamp01((b * (1 - dryMix) + 0.30 * dryMix) * shade),
      rough: clamp01(0.88 + (1 - blades) * 0.10),
      height: h,
    };
  },

  /** Fine directional brushed metal (seamless integer-period micro-hairlines) */
  brushed_metal(u, v, p) {
    const seed = p.seed ?? 263;
    // Fine horizontal micro-brushing with strictly periodic integer frequencies (zero wavy seams)
    const fineLine = tileNoise(u, v * 8, 16, seed + 13) * 0.55 + tileNoise(u, v * 16, 32, seed + 29) * 0.45;
    const broadSheen = tileFbm(u, v * 2, 4, 3, seed + 47);
    const tone = 0.95 + (fineLine - 0.5) * 0.08 + (broadSheen - 0.5) * 0.05;
    const [r, g, b] = p.baseColor || [0.80, 0.82, 0.84];
    const rough = clamp01((p.roughness ?? 0.30) + (fineLine - 0.5) * 0.08 + (broadSheen - 0.5) * 0.04);
    const h = clamp01(0.5 + (fineLine - 0.5) * 0.55 + (broadSheen - 0.5) * 0.20);
    return {
      r: clamp01(r * tone),
      g: clamp01(g * tone),
      b: clamp01(b * tone),
      rough,
      height: h,
    };
  },

  /** Polished veined Carrara / Calacatta marble (organic ridged mineral veins, no contour rings) */
  marble(u, v, p) {
    const seed = p.seed ?? 307;
    // Broad soft smoky mineral clouds
    const cloud = tileFbm(u, v, 3, 4, seed + 5, 0.54);
    const cloud2 = tileFbm(u + 0.31, v + 0.17, 5, 3, seed + 23, 0.55);
    // Domain-warped ridged fBm produces organic branching fractures rather than concentric rings
    const wx = tileFbm(u, v, 3, 3, seed + 41) * 0.24;
    const wy = tileFbm(u + 0.5, v + 0.5, 3, 3, seed + 67) * 0.24;
    const f1 = tileFbm(u + wx, v + wy, 3, 5, seed + 97, 0.56);
    const f2 = tileFbm(u * 2 - wy * 0.8, v * 2 + wx * 0.8, 4, 4, seed + 131, 0.58);

    const ridge1 = 1.0 - Math.abs(f1 * 2.0 - 1.0);
    const ridge2 = 1.0 - Math.abs(f2 * 2.0 - 1.0);
    const broadVein = smoothstep(0.76, 0.96, ridge1) * 0.55;
    const crispVein = smoothstep(0.89, 0.985, ridge1) * 0.65 + smoothstep(0.90, 0.99, ridge2) * 0.35;
    const vein = clamp01(broadVein * 0.55 + crispVein * 0.70);

    const [r, g, b] = p.baseColor || [0.91, 0.90, 0.88];
    const [vr, vg, vb] = p.veinColor || [0.46, 0.47, 0.50];
    const stoneShade = 0.88 + cloud * 0.14 - (1 - cloud2) * 0.05;
    const outR = lerp(r * stoneShade, vr, vein * 0.68);
    const outG = lerp(g * stoneShade, vg, vein * 0.68);
    const outB = lerp(b * stoneShade, vb, vein * 0.68);
    const rough = clamp01((p.roughness ?? 0.11) + vein * 0.10 + (0.5 - cloud) * 0.03);
    const h = clamp01(0.72 - crispVein * 0.28 + cloud * 0.12);
    return {
      r: clamp01(outR),
      g: clamp01(outG),
      b: clamp01(outB),
      rough,
      height: h,
    };
  },

  /** Fine pebbled saddle / full-grain leather (细粒面荔枝纹皮革) */
  leather(u, v, p) {
    const seed = p.seed ?? 353;
    const cells = p.cells ?? 24;
    // Organic periodic domain warp turns straight Voronoi borders into soft natural hide grain
    const warpAmp = 0.38 / cells;
    const wu = u + (tileFbm(u, v, 8, 2, seed + 5, 0.5) - 0.5) * warpAmp;
    const wv = v + (tileFbm(u + 0.37, v + 0.71, 8, 2, seed + 19, 0.5) - 0.5) * warpAmp;
    const grain = tileVoronoi(wu, wv, cells, seed + 11, 0.85);
    const micro = tileFbm(u, v, 32, 3, seed + 43, 0.55);
    const hideVar = tileFbm(u, v, 4, 3, seed + 89, 0.52);

    // Smooth rounded convex domes (zero sharp V-grooves so it reads as supple pebbles, never mud cracks)
    const softCrease = smoothstep(0.0, 0.38, grain.edge);
    const dome = smoothstep(0.86, 0.0, grain.f1);
    const pebble = 0.58 * dome + 0.42 * (softCrease * (0.35 + 0.65 * dome));

    const [r, g, b] = p.baseColor || [0.54, 0.32, 0.19];
    // Warm soft tonal relief (~18%) + natural hide variation; avoids dark crack lines while surviving OIDN
    const tone = (0.86 + pebble * 0.19 + (grain.id - 0.5) * 0.05) * (0.92 + hideVar * 0.16);
    const rough = clamp01(
      (p.roughness ?? 0.28) + (1.0 - pebble) * 0.30 + (0.5 - micro) * 0.05 + (0.5 - hideVar) * 0.05,
    );
    const h = clamp01(0.24 + pebble * 0.64 + (micro - 0.5) * 0.06 + (hideVar - 0.5) * 0.06);
    return {
      r: clamp01(r * tone),
      g: clamp01(g * tone * (0.98 + hideVar * 0.04)),
      b: clamp01(b * tone * (0.95 + hideVar * 0.06)),
      rough,
      height: h,
    };
  },

  /** Woven textile fabric / upholstery cloth (经纬编织布料) */
  weave(u, v, p) {
    const seed = p.seed ?? 397;
    const threads = p.threads ?? 32;
    const tu = u * threads;
    const tv = v * threads;
    const iu = Math.floor(tu);
    const iv = Math.floor(tv);
    const fu = tu - iu;
    const fv = tv - iv;

    const warpOnTop = ((iu + iv) & 1) === 0;
    const warpProfile = Math.sin(fu * Math.PI);
    const weftProfile = Math.sin(fv * Math.PI);
    const threadH = warpOnTop
      ? warpProfile * (0.72 + 0.28 * Math.sin(fv * Math.PI))
      : weftProfile * (0.72 + 0.28 * Math.sin(fu * Math.PI));

    const fiber = tileFbm(u, v, 64, 3, seed + 17, 0.62);
    const dye = tileFbm(u, v, 6, 3, seed + 53);

    const [r, g, b] = p.baseColor || [0.68, 0.66, 0.64];
    const shade = (0.74 + threadH * 0.34) * (0.92 + dye * 0.14) * (0.95 + fiber * 0.10);
    const rough = clamp01((p.roughness ?? 0.90) + (1.0 - threadH) * 0.08);
    const h = clamp01(threadH * 0.82 + fiber * 0.18);
    return {
      r: clamp01(r * shade),
      g: clamp01(g * shade),
      b: clamp01(b * shade),
      rough,
      height: h,
    };
  },
};

export function listProceduralMaterials() {
  return Object.keys(GENERATORS);
}

/**
 * Synthesizes a complete seamless PBR texture triple ({ map, normalMap, roughnessMap })
 * from a pure mathematical formula spec in ~20–60 ms.
 */
export function generateProceduralPbrSet(THREE, spec, defaultSize = 512) {
  const type = spec.type || 'stucco';
  const fn = GENERATORS[type] || GENERATORS.stucco;
  const size = spec.size || defaultSize;

  const albedoRgba = new Uint8Array(size * size * 4);
  const roughRgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  const effectiveSpec = spec.baseColor || !spec.color ? spec : { ...spec, baseColor: spec.color };
  const inv = 1 / size;
  for (let y = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const sample = fn(u, v, effectiveSpec);
      const pIdx = y * size + x;
      const cIdx = pIdx * 4;

      albedoRgba[cIdx] = Math.round(sample.r * 255);
      albedoRgba[cIdx + 1] = Math.round(sample.g * 255);
      albedoRgba[cIdx + 2] = Math.round(sample.b * 255);
      albedoRgba[cIdx + 3] = 255;

      const rv = Math.round(sample.rough * 255);
      roughRgba[cIdx] = rv;
      roughRgba[cIdx + 1] = rv;
      roughRgba[cIdx + 2] = rv;
      roughRgba[cIdx + 3] = 255;

      height[pIdx] = sample.height;
    }
  }

  const normalRgba = heightToNormalRgba(height, size, spec.bumpStrength ?? 2.2);

  return {
    map: makeDataTexture(THREE, albedoRgba, size, true),
    normalMap: makeDataTexture(THREE, normalRgba, size, false),
    roughnessMap: makeDataTexture(THREE, roughRgba, size, false),
  };
}
