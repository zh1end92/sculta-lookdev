import { ProceduralEquirectTexture } from 'three-gpu-pathtracer';

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function hash2(ix, iy, seed) {
  let n = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothNoise(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const v00 = hash2(ix, iy, seed);
  const v10 = hash2(ix + 1, iy, seed);
  const v01 = hash2(ix, iy + 1, seed);
  const v11 = hash2(ix + 1, iy + 1, seed);
  return lerp(lerp(v00, v10, sx), lerp(v01, v11, sx), sy);
}

function cloudFbm(x, y) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < 4; i++) {
    s += smoothNoise(x * f, y * f, 41 + i * 73) * a;
    f *= 2.07;
    a *= 0.5;
  }
  return s;
}

/**
 * Generates a pure-math 16-bit HDR 360° physical sky environment map
 * (Rayleigh sky gradient + Mie horizon haze + HDR solar disc + procedural cumulus clouds)
 * — zero `.hdr` files required.
 */
export function createProceduralHdrSky(cfg = {}) {
  const width = cfg.width || 512;
  const height = cfg.height || 256;
  const elevRad = ((cfg.sunElevationDeg ?? 38) * Math.PI) / 180;
  const azimRad = ((cfg.sunAzimuthDeg ?? 42) * Math.PI) / 180;
  const cloudCover = cfg.cloudCover ?? 0.38;
  const sunIntensity = cfg.sunRadiance ?? 48.0;
  const skyScale = cfg.skyRadiance ?? 1.4;

  // Unit sun direction (Y-up)
  const sx = Math.cos(elevRad) * Math.sin(azimRad);
  const sy = Math.sin(elevRad);
  const sz = Math.cos(elevRad) * Math.cos(azimRad);

  // Palette shifts automatically with sun elevation (daylight -> golden hour -> twilight dusk)
  const dayFactor = clamp01((cfg.sunElevationDeg ?? 38) / 30);
  const sunsetFactor = clamp01(1 - Math.abs((cfg.sunElevationDeg ?? 38) - 8) / 16);

  const zenith = cfg.zenithColor || [
    lerp(0.05, 0.14, dayFactor),
    lerp(0.09, 0.34, dayFactor),
    lerp(0.24, 0.85, dayFactor),
  ];
  const horizon = cfg.horizonColor || [
    lerp(0.32, 0.72, dayFactor) + sunsetFactor * 0.55,
    lerp(0.26, 0.82, dayFactor) + sunsetFactor * 0.18,
    lerp(0.38, 0.96, dayFactor) - sunsetFactor * 0.32,
  ];
  const sunColor = cfg.sunColor || [
    1.0,
    lerp(0.55, 0.94, dayFactor),
    lerp(0.25, 0.84, dayFactor),
  ];
  const groundColor = cfg.groundColor || [
    lerp(0.07, 0.24, dayFactor),
    lerp(0.07, 0.23, dayFactor),
    lerp(0.09, 0.21, dayFactor),
  ];

  const envTex = new ProceduralEquirectTexture(width, height);
  envTex.generationCallback = (polar, _uv, _coord, color) => {
    const sinPhi = Math.sin(polar.phi);
    const dx = sinPhi * Math.sin(polar.theta);
    const dy = Math.cos(polar.phi);
    const dz = sinPhi * Math.cos(polar.theta);

    if (dy < 0) {
      // Lower hemisphere: smooth ground bounce
      const gFade = Math.pow(clamp01(-dy), 0.35);
      color.setRGB(
        lerp(horizon[0] * 0.45, groundColor[0], gFade) * skyScale,
        lerp(horizon[1] * 0.45, groundColor[1], gFade) * skyScale,
        lerp(horizon[2] * 0.45, groundColor[2], gFade) * skyScale,
      );
      return;
    }

    // Upper hemisphere: Rayleigh zenith-to-horizon gradient
    const t = Math.pow(clamp01(dy), 0.52);
    let r = lerp(horizon[0], zenith[0], t) * skyScale;
    let g = lerp(horizon[1], zenith[1], t) * skyScale;
    let b = lerp(horizon[2], zenith[2], t) * skyScale;

    // Mie forward scattering aureole around the sun
    const cosTheta = clamp01(dx * sx + dy * sy + dz * sz);
    const mieWide = Math.pow(cosTheta, 6) * (0.28 + sunsetFactor * 0.55);
    const mieTight = Math.pow(cosTheta, 64) * 1.4;
    r += sunColor[0] * (mieWide + mieTight);
    g += sunColor[1] * (mieWide + mieTight);
    b += sunColor[2] * (mieWide + mieTight);

    // Procedural planar-projected cumulus clouds
    if (cloudCover > 0.01 && dy > 0.03) {
      const proj = 1.6 / (dy + 0.14);
      const cx = dx * proj;
      const cz = dz * proj;
      const cRaw = cloudFbm(cx * 0.55 + 3.1, cz * 0.55 + 1.7);
      const thresh = 0.72 - cloudCover * 0.42;
      const density = clamp01((cRaw - thresh) / 0.28) * clamp01((dy - 0.03) * 5.0);
      if (density > 0.001) {
        const lit = 0.78 + Math.pow(cosTheta, 3) * 0.55;
        const cr = (0.85 * dayFactor + sunsetFactor * 0.55 + 0.15) * lit * skyScale;
        const cg = (0.88 * dayFactor + sunsetFactor * 0.25 + 0.14) * lit * skyScale;
        const cb = (0.94 * dayFactor + 0.18) * lit * skyScale;
        r = lerp(r, cr, density * 0.75);
        g = lerp(g, cg, density * 0.75);
        b = lerp(b, cb, density * 0.75);
      }
    }

    // Crisp physical HDR solar disc (angular radius ~1.6 deg for soft architectural shadows)
    if (sunIntensity > 0 && cosTheta > 0.9992) {
      const disc = clamp01((cosTheta - 0.9992) / 0.0005);
      r += sunColor[0] * sunIntensity * disc;
      g += sunColor[1] * sunIntensity * disc;
      b += sunColor[2] * sunIntensity * disc;
    }

    color.setRGB(r, g, b);
  };

  envTex.update();
  return envTex;
}

function smoothstep(e0, e1, x) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function buildSoftboxFrame(panel) {
  const elev = ((panel.elevationDeg ?? 45) * Math.PI) / 180;
  const azim = ((panel.azimuthDeg ?? 35) * Math.PI) / 180;
  const dx = Math.cos(elev) * Math.sin(azim);
  const dy = Math.sin(elev);
  const dz = Math.cos(elev) * Math.cos(azim);

  // Tangent right vector perpendicular to world Y
  let rx = dz;
  let rz = -dx;
  const rLen = Math.hypot(rx, rz);
  if (rLen < 1e-5) {
    rx = 1;
    rz = 0;
  } else {
    rx /= rLen;
    rz /= rLen;
  }
  // Up tangent = dir x right
  const ux = dy * rz;
  const uy = dz * rx - dx * rz;
  const uz = -dy * rx;

  return {
    dx, dy, dz,
    rx, ry: 0, rz,
    ux, uy, uz,
    halfW: panel.halfWidth ?? 0.55,
    halfH: panel.halfHeight ?? 0.28,
    feather: panel.feather ?? 0.08,
    radiance: panel.radiance ?? 8.0,
    color: panel.color || [1, 1, 1],
  };
}

/**
 * Generates a pure-math 16-bit HDR 360° photography studio softbox environment map
 * (`style: "light" | "dark"`) with rectangular feathered key/fill/rim lightboxes
 * — zero `.hdr` files required.
 */
export function createProceduralStudioEnv(cfg = {}) {
  const width = cfg.width || 512;
  const height = cfg.height || 256;
  const isDark = cfg.style === 'dark';

  const zenith = cfg.zenithColor || (isDark ? [0.015, 0.018, 0.024] : [0.22, 0.23, 0.26]);
  const horizon = cfg.horizonColor || (isDark ? [0.026, 0.029, 0.036] : [0.30, 0.31, 0.34]);
  const floor = cfg.floorColor || (isDark ? [0.012, 0.014, 0.018] : [0.16, 0.17, 0.19]);

  // Calibrated physically based studio lightboxes (target total E/pi ~ 0.72 light, ~0.45 dark)
  // so contact shadows ground subjects cleanly and highlights never clip neutral studio backdrops.
  const defaultPanels = isDark
    ? [
        // Crisp directional key softbox (front-right-above) for clear shadows & metallic modeling
        { azimuthDeg: 48, elevationDeg: 38, halfWidth: 0.34, halfHeight: 0.22, feather: 0.06, radiance: 6.0, color: [1.0, 0.97, 0.93] },
        // Broad high studio canopy clearing the cyclorama wall so horizontal metal tops catch soft highlights
        { azimuthDeg: -140, elevationDeg: 64, halfWidth: 0.78, halfHeight: 0.38, feather: 0.14, radiance: 3.2, color: [0.92, 0.95, 1.0] },
        // Cool sculptural side-left rim strip positioned clear of the backdrop wall
        { azimuthDeg: -58, elevationDeg: 30, halfWidth: 0.24, halfHeight: 0.42, feather: 0.08, radiance: 3.4, color: [0.76, 0.88, 1.0] },
        // Warm right-back rim strip clearing the side of the cyclorama to outline dark silhouettes
        { azimuthDeg: 132, elevationDeg: 34, halfWidth: 0.24, halfHeight: 0.42, feather: 0.08, radiance: 6.2, color: [1.0, 0.86, 0.70] },
      ]
    : [
        // Primary directional key softbox (casts soft grounding shadow to left-rear)
        { azimuthDeg: 48, elevationDeg: 36, halfWidth: 0.34, halfHeight: 0.22, feather: 0.07, radiance: 4.8, color: [1.0, 0.97, 0.93] },
        // Soft cool fill box on left (lifts shadow side without erasing key shadow)
        { azimuthDeg: -74, elevationDeg: 24, halfWidth: 0.38, halfHeight: 0.24, feather: 0.10, radiance: 1.5, color: [0.88, 0.94, 1.0] },
        // Slim rear-top rim strip for crisp bevel and curved specular highlights
        { azimuthDeg: -152, elevationDeg: 44, halfWidth: 0.44, halfHeight: 0.11, feather: 0.06, radiance: 3.6, color: [1.0, 0.99, 0.97] },
      ];

  const panels = (Array.isArray(cfg.panels) ? cfg.panels : defaultPanels).map(buildSoftboxFrame);

  const envTex = new ProceduralEquirectTexture(width, height);
  envTex.generationCallback = (polar, _uv, _coord, color) => {
    const sinPhi = Math.sin(polar.phi);
    const dx = sinPhi * Math.sin(polar.theta);
    const dy = Math.cos(polar.phi);
    const dz = sinPhi * Math.cos(polar.theta);

    let r, g, b;
    if (dy < 0) {
      const gf = Math.pow(clamp01(-dy), 0.45);
      r = lerp(horizon[0], floor[0], gf);
      g = lerp(horizon[1], floor[1], gf);
      b = lerp(horizon[2], floor[2], gf);
    } else {
      const uf = Math.pow(clamp01(dy), 0.55);
      r = lerp(horizon[0], zenith[0], uf);
      g = lerp(horizon[1], zenith[1], uf);
      b = lerp(horizon[2], zenith[2], uf);
    }

    for (let i = 0; i < panels.length; i++) {
      const p = panels[i];
      const dDot = dx * p.dx + dy * p.dy + dz * p.dz;
      if (dDot <= 0.15) continue;
      const u = Math.abs((dx * p.rx + dy * p.ry + dz * p.rz) / dDot);
      const v = Math.abs((dx * p.ux + dy * p.uy + dz * p.uz) / dDot);
      const mw = 1.0 - smoothstep(p.halfW - p.feather, p.halfW + p.feather, u);
      const mh = 1.0 - smoothstep(p.halfH - p.feather, p.halfH + p.feather, v);
      const mask = mw * mh;
      if (mask > 0.001) {
        r += p.color[0] * p.radiance * mask;
        g += p.color[1] * p.radiance * mask;
        b += p.color[2] * p.radiance * mask;
      }
    }

    color.setRGB(r, g, b);
  };

  envTex.update();
  return envTex;
}
