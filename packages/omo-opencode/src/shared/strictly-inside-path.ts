import { sep } from "node:path"

/**
 * Both sides are already canonical (realpath per existing component, the same uncreated tail), so
 * an exact prefix is the volume's own identity rule: one string per entry on a case-insensitive
 * volume, distinct strings for distinct entries on a case-sensitive one. path.relative would fold
 * case on win32 regardless of the volume and let `.omo/../.OMO/x.md` through on a case-sensitive directory.
 */
export function isStrictlyInsidePath(path: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return path.length > prefix.length && path.startsWith(prefix)
}
