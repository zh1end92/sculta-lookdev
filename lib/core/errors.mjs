/**
 * Canonical structured error & warning catalog for sculta-lookdev v1.0.
 * Shared across core, runtime, and CLI --json responses.
 */

export const ERROR_CODES = Object.freeze({
  INVALID_ARGS: 'ERR_INVALID_ARGS',
  FILE_NOT_FOUND: 'ERR_FILE_NOT_FOUND',
  PATH_OUTSIDE_ROOT: 'ERR_PATH_OUTSIDE_ROOT',
  UNSUPPORTED_GLB: 'ERR_UNSUPPORTED_GLB',
  UNNAMED_MATERIAL: 'ERR_UNNAMED_MATERIAL',
  INVALID_RECIPE: 'ERR_INVALID_RECIPE',
  UNKNOWN_PRESET: 'ERR_UNKNOWN_PRESET',
  ASSET_FETCH_FAILED: 'ERR_ASSET_FETCH',
  CACHE_MISSING: 'ERR_CACHE_MISSING',
  CACHE_CORRUPT: 'ERR_CACHE_CORRUPT',
  BROWSER_NOT_FOUND: 'ERR_BROWSER_NOT_FOUND',
  RENDER_TIMEOUT: 'ERR_RENDER_TIMEOUT',
  RENDER_FAILED: 'ERR_RENDER_FAILED',
});

export const WARNING_CODES = Object.freeze({
  UNASSIGNED_PART: 'WARN_UNASSIGNED_PART',
  UNMATCHED_MATERIAL: 'WARN_UNMATCHED_MATERIAL',
  UNUSED_RECIPE_MATERIAL: 'WARN_UNUSED_RECIPE_MATERIAL',
  ZUP_MODEL: 'WARN_ZUP_MODEL',
  DENOISE_FALLBACK: 'WARN_DENOISE_FALLBACK',
  RESOLUTION_FALLBACK: 'WARN_RESOLUTION_FALLBACK',
});

export class LookdevError extends Error {
  constructor(code, message, { hint = null, details = undefined } = {}) {
    super(message);
    this.name = 'LookdevError';
    this.code = code || ERROR_CODES.RENDER_FAILED;
    this.hint = hint || null;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    const out = { code: this.code, message: this.message };
    if (this.hint) out.hint = this.hint;
    if (this.details !== undefined) out.details = this.details;
    return out;
  }
}

export function makeWarning(code, message, hint = null) {
  const out = { code, message };
  if (hint) out.hint = hint;
  return out;
}

export function formatSuccessJson(command, data, warnings = []) {
  return {
    ok: true,
    command,
    data,
    warnings,
  };
}

export function formatErrorJson(command, err) {
  if (err instanceof LookdevError) {
    return {
      ok: false,
      command: command || 'unknown',
      error: err.toJSON(),
    };
  }
  const code = err?.code === 'ENOENT' ? ERROR_CODES.FILE_NOT_FOUND : ERROR_CODES.RENDER_FAILED;
  return {
    ok: false,
    command: command || 'unknown',
    error: {
      code,
      message: err?.message || String(err),
    },
  };
}
