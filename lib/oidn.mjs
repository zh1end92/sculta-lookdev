import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const USER_AGENT = 'sculta-lookdev/0.1.0 (https://github.com/zh1end92/sculta-lookdev)';

export const WEIGHT_SOURCES = {
  balanced: {
    file: 'rt_hdr_alb_nrm.tza',
    sha256: 'e586ef2ff48d7fbb7611986405220ed8fc5c13ca79bfc40be4dc742fbf959e1a',
    urls: [
      'https://cdn.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
      'https://fastly.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
      'https://gcore.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm.tza',
    ],
  },
  small: {
    file: 'rt_hdr_alb_nrm_small.tza',
    sha256: null,
    urls: [
      'https://cdn.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
      'https://fastly.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
      'https://gcore.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/rt_hdr_alb_nrm_small.tza',
    ],
  },
};

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Downloads (or verifies offline) Intel Open Image Denoise (OIDN) guided
 * HDR+Albedo+Normal weights (`.tza`) into `<cacheDir>/oidn/` with SHA-256 verification.
 */
export async function fetchOidnWeights(cacheDir, profile = 'balanced', { offline = false } = {}) {
  const spec = WEIGHT_SOURCES[profile] || WEIGHT_SOURCES.balanced;
  const destDir = path.join(cacheDir, 'oidn');
  const destPath = path.join(destDir, spec.file);

  try {
    const existingBuf = await fs.readFile(destPath);
    if (existingBuf.length > 100_000) {
      const actualHash = sha256Hex(existingBuf);
      if (!spec.sha256 || actualHash === spec.sha256) {
        return { profile, file: spec.file, path: destPath, bytes: existingBuf.length, sha256: actualHash, cached: true, verified: true };
      }
      if (offline) {
        throw new Error(`OIDN cache corrupted (${spec.file}): SHA-256 mismatch (expected ${spec.sha256}, got ${actualHash})`);
      }
    }
  } catch (err) {
    if (offline) {
      throw new Error(`Offline mode: OIDN weights missing or invalid at ${destPath}: ${err.message}`);
    }
  }

  await fs.mkdir(destDir, { recursive: true });
  let lastErr = null;
  for (const url of spec.urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100_000) throw new Error(`Unexpected small payload (${buf.length} B) from ${url}`);
      const actualHash = sha256Hex(buf);
      if (spec.sha256 && actualHash !== spec.sha256) {
        throw new Error(`SHA-256 mismatch from ${url}: expected ${spec.sha256}, got ${actualHash}`);
      }
      await fs.writeFile(destPath, buf);
      return { profile, file: spec.file, path: destPath, bytes: buf.length, sha256: actualHash, cached: false, verified: Boolean(spec.sha256) };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to download OIDN weights (${spec.file}): ${lastErr?.message || lastErr}`);
}
