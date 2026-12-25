import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './hash.mjs';
import { OIDN_WEIGHT_FILE, OIDN_WEIGHT_SHA256, getOidnWeightPath, getOidnWeightUrl } from './cache.mjs';
import { ERROR_CODES, LookdevError } from './errors.mjs';

const USER_AGENT = 'sculta-lookdev/1.0.0 (https://github.com/zh1end92/sculta-lookdev)';
const MIN_WEIGHTS_BYTES = 100_000;

export const OIDN_WEIGHT_URLS = Object.freeze([
  `https://cdn.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/${OIDN_WEIGHT_FILE}`,
  `https://fastly.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/${OIDN_WEIGHT_FILE}`,
  `https://gcore.jsdelivr.net/gh/pmndrs/denoiser-weights@models-v3/tzas/${OIDN_WEIGHT_FILE}`,
]);

/**
 * Ensures the pinned Intel OIDN guided Albedo+Normal weights exist under `<pkgRoot>/cache/oidn/`
 * and match the exact SHA-256 digest. Strictly never performs network I/O when `offline: true`.
 */
export async function ensureOidnWeights(pkgRoot, { offline = false, fetchImpl = globalThis.fetch } = {}) {
  const destPath = getOidnWeightPath(pkgRoot);
  const urlPath = getOidnWeightUrl();

  let readErr = null;
  try {
    const existingBuf = await fs.readFile(destPath);
    if (existingBuf.length < MIN_WEIGHTS_BYTES) {
      throw new LookdevError(
        ERROR_CODES.CACHE_CORRUPT,
        `OIDN weights file is truncated (${existingBuf.length} bytes < ${MIN_WEIGHTS_BYTES}): ${destPath}`,
        { hint: 'Re-run without --offline (or run `sculta-lookdev fetch <recipe.json>`) to re-download verified weights.' },
      );
    }
    const actualHash = sha256Hex(existingBuf);
    if (actualHash !== OIDN_WEIGHT_SHA256) {
      throw new LookdevError(
        ERROR_CODES.CACHE_CORRUPT,
        `OIDN weights SHA-256 mismatch at ${destPath} (expected ${OIDN_WEIGHT_SHA256}, got ${actualHash}).`,
        { hint: 'Re-run without --offline (or run `sculta-lookdev fetch <recipe.json>`) to re-download verified weights.' },
      );
    }
    return {
      file: OIDN_WEIGHT_FILE,
      path: destPath,
      url: urlPath,
      bytes: existingBuf.length,
      sha256: actualHash,
      cached: true,
    };
  } catch (err) {
    readErr = err;
  }

  if (offline) {
    if (readErr instanceof LookdevError) throw readErr;
    throw new LookdevError(
      ERROR_CODES.CACHE_MISSING,
      `Offline mode: OIDN denoiser weights missing at ${destPath}.`,
      { hint: 'Run without --offline, or run `sculta-lookdev fetch <recipe.json>` while online first.' },
    );
  }

  await fs.mkdir(path.dirname(destPath), { recursive: true });
  let lastErr = null;
  for (const url of OIDN_WEIGHT_URLS) {
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < MIN_WEIGHTS_BYTES) {
        throw new Error(`Unexpected small payload (${buf.length} B) from ${url}`);
      }
      const actualHash = sha256Hex(buf);
      if (actualHash !== OIDN_WEIGHT_SHA256) {
        throw new Error(`SHA-256 mismatch from ${url} (expected ${OIDN_WEIGHT_SHA256}, got ${actualHash})`);
      }
      await fs.writeFile(destPath, buf);
      return {
        file: OIDN_WEIGHT_FILE,
        path: destPath,
        url: urlPath,
        bytes: buf.length,
        sha256: actualHash,
        cached: false,
      };
    } catch (err) {
      lastErr = err;
    }
  }

  throw new LookdevError(
    ERROR_CODES.CACHE_MISSING,
    `Failed to download OIDN denoiser weights (${OIDN_WEIGHT_FILE}): ${lastErr?.message || lastErr}`,
    { hint: 'Check network connectivity or retry with --no-denoise to preview without OIDN denoising.' },
  );
}
