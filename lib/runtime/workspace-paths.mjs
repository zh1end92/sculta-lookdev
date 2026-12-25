import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, LookdevError } from '../core/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..', '..');

/** Returns true iff `childPath` is equal to or strictly inside `parentDir` (cross-drive safe on Windows). */
export function isInsideDir(parentDir, childPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves the workspace root for serving local model/recipe files:
 * explicit `--root` > `PKG_ROOT` (if target inside package) > `process.cwd()` (if inside cwd) > target's directory.
 */
export function resolveWorkspaceRoot(explicitRoot, targetFilePath) {
  if (explicitRoot) return path.resolve(explicitRoot);
  if (targetFilePath) {
    const absTarget = path.resolve(targetFilePath);
    if (isInsideDir(PKG_ROOT, absTarget)) return PKG_ROOT;
    if (isInsideDir(process.cwd(), absTarget)) return process.cwd();
    return path.dirname(absTarget);
  }
  return PKG_ROOT;
}

/**
 * Converts an absolute file path into a POSIX URL path served by the local studio server.
 * Explicitly rejects paths outside `workspaceRoot` (including cross-drive Windows paths).
 */
export function toWorkspaceUrlPath(workspaceRoot, absFilePath, { allowPkgFallback = false } = {}) {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedFile = path.resolve(absFilePath);

  if (isInsideDir(resolvedRoot, resolvedFile)) {
    const rel = path.relative(resolvedRoot, resolvedFile).replace(/\\/g, '/');
    return '/' + rel;
  }
  if (allowPkgFallback && isInsideDir(PKG_ROOT, resolvedFile)) {
    const rel = path.relative(PKG_ROOT, resolvedFile).replace(/\\/g, '/');
    return '/sculta-lookdev/' + rel;
  }
  throw new LookdevError(
    ERROR_CODES.PATH_OUTSIDE_ROOT,
    `Path "${resolvedFile}" is outside workspace root "${resolvedRoot}" (or on a different drive).`,
    { hint: 'Pass --root pointing to a directory containing the model file.' },
  );
}

/** Resolves a recipe's `model` field into a safe absolute filesystem path inside `workspaceRoot`. */
export function resolveModelFilePath(workspaceRoot, modelField) {
  const rel = String(modelField || '').replace(/^\//, '').replace(/^\.\//, '');
  const abs = path.resolve(workspaceRoot, rel);
  if (!isInsideDir(workspaceRoot, abs)) {
    throw new LookdevError(
      ERROR_CODES.PATH_OUTSIDE_ROOT,
      `Recipe model "${modelField}" resolves outside workspace root "${workspaceRoot}".`,
      { hint: 'Keep recipe.model relative to --root (e.g. "dist/model.glb").' },
    );
  }
  return abs;
}
