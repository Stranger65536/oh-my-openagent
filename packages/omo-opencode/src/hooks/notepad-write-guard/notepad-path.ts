import { normalize, sep } from "path"

const NOTEPAD_ROOTS = [normalize(".sisyphus/notepads"), normalize(".omo/notepads")] as const

function hasNotepadRoot(normalizedPath: string, notepadRoot: string): boolean {
  return (
    normalizedPath === notepadRoot ||
    normalizedPath.startsWith(`${notepadRoot}${sep}`) ||
    normalizedPath.includes(`${sep}${notepadRoot}${sep}`)
  )
}

const PATH_FIELDS = ["filePath", "path", "file_path"] as const

export function isNotepadPath(filePath: string): boolean {
  const normalizedPath = normalize(filePath)
  return NOTEPAD_ROOTS.some((notepadRoot) => hasNotepadRoot(normalizedPath, notepadRoot))
}

export function resolveNotepadWritePaths(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return []
  const a = args as Record<string, unknown>
  return PATH_FIELDS.flatMap((field) => (typeof a[field] === "string" ? [a[field]] : []))
}

export function resolveNotepadWritePath(args: unknown): string | undefined {
  return resolveNotepadWritePaths(args)[0]
}
