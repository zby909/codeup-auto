import path from 'node:path';
import { areAllSegmentsNonSymlinkDirs, isLexicalPathInsideRoot } from '../run-assets.js';

/**
 * Strictly validates a worktree-relative candidate path BEFORE any normalization strips prefixes:
 * - Rejects empty strings, NUL bytes, leading `/` or `\`, UNC paths (`\\server\share`),
 *   POSIX/Windows absolute paths, and Windows drive-letter prefixes (`C:\...`, `C:foo`).
 * - Rejects `.` or `..` path segments.
 * - Verifies lexical containment inside `worktreePath`.
 * - Verifies EVERY directory segment from `worktreePath` down to `path.dirname(fullPath)`
 *   is a real non-symlink directory (never traverses intermediate junctions/symlinks out of the worktree).
 */
export function resolveSafeWorktreeCandidatePath(
  worktreePath: string,
  rawRel: string
): { normRel: string; fullPath: string } | null {
  if (!worktreePath || typeof rawRel !== 'string' || !rawRel) return null;
  if (
    rawRel.includes('\0') ||
    rawRel.startsWith('/') ||
    rawRel.startsWith('\\') ||
    path.isAbsolute(rawRel) ||
    /^[a-zA-Z]:/.test(rawRel)
  ) {
    return null;
  }
  const normRel = rawRel.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normRel) return null;
  const parts = normRel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  const fullPath = path.join(worktreePath, ...parts);
  if (!isLexicalPathInsideRoot(fullPath, worktreePath)) return null;
  if (!areAllSegmentsNonSymlinkDirs(worktreePath, path.dirname(fullPath))) return null;
  return { normRel, fullPath };
}
