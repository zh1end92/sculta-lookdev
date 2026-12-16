import fs from 'node:fs/promises';
import path from 'node:path';

const USER_AGENT = 'sculta-lookdev/0.1.0 (https://github.com/wrong-nebula/sculta)';

const WEIGHT_SOURCES = {
  balanced: {
    file: 'rt_hdr_alb_nrm.tza',
    urls: [
      'https://cdn.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
      'https://fastly.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
      'https://gcore.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
    ],
  },
  small: {
    file: 'rt_hdr_alb_nrm_small.tza',
    urls: [
      'https://cdn.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
      'https://fastly.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
      'https://gcore.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
    ],
  },
};

/**
 * Downloads and caches Intel Open Image Denoise (OIDN) guided HDR+Albedo+Normal
 * weights (`.tza`) into `<cacheDir>/oidn/`.
 */
export async function fetchOidnWeights(cacheDir, profile = 'balanced') {
  const spec = WEIGHT_SOURCES[profile] || WEIGHT_SOURCES.balanced;
  const destDir = path.join(cacheDir, 'oidn');
  const destPath = path.join(destDir, spec.file);

  try {
    const st = await fs.stat(destPath);
    if (st.size > 100_000) {
      return { profile, file: spec.file, path: destPath, bytes: st.size, cached: true };
    }
  } catch {
    // not cached yet
  }

  await fs.mkdir(destDir, { recursive: true });
  let lastErr = null;
  for (const url of spec.urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      // Guard against Git LFS text pointers (~130 bytes)
      if (buf.length < 100_000) throw new Error(`Unexpected small payload (${buf.length} B) from ${url}`);
      await fs.writeFile(destPath, buf);
      return { profile, file: spec.file, path: destPath, bytes: buf.length, cached: false };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to download OIDN weights (${spec.file}): ${lastErr?.message || lastErr}`);
}
