/**
 * File icon identity derived from a path (V-75).
 *
 * Pure `path -> icon identity` mapping. It resolves WHICH icon a file row
 * should show, not what that icon looks like: the identity is a stable `id`
 * plus a coarse `kind`, and the rendering layer owns the glyph. Keeping the
 * decision here means the file tree, the changed-files card, attachment chips
 * and the diff header all agree on "this is a TypeScript test file" without
 * three copies of an extension switch.
 *
 * Total function: it NEVER throws and ALWAYS returns an identity. A file row
 * that crashes because a path had a weird shape is a worse bug than a generic
 * icon, so every unmapped input lands on `UNKNOWN_FILE_ICON_ID`.
 *
 * Dependency-free so it is importable from `node --test`, server components
 * and the desktop shell alike.
 */

export const UNKNOWN_FILE_ICON_ID = "unknown"

export type FileIconKind =
  | "code"
  | "markup"
  | "style"
  | "data"
  | "doc"
  | "image"
  | "media"
  | "archive"
  | "config"
  | "unknown"

/** How `id` was resolved. `none` means the fallback identity was used. */
export type FileIconMatch = "filename" | "compound-extension" | "extension" | "none"

export type FileIconIdentity = {
  /** Stable icon id. `unknown` when nothing matched. */
  id: string
  kind: FileIconKind
  /**
   * Lowercase extension WITHOUT the leading dot (`"ts"`, `"test.mts"`,
   * `"tar.gz"`). Empty string when the name has no extension — including
   * dotfiles like `.gitignore`, where the dot starts the NAME, not an
   * extension.
   */
  extension: string
  /** Basename starts with a dot. */
  isDotfile: boolean
  matchedBy: FileIconMatch
  /** Convenience: `matchedBy !== "none"`. */
  known: boolean
}

type IconMapping = { id: string; kind: FileIconKind }

/** Exact basename matches (lowercased). Highest precedence. */
const FILENAME_TABLE: Record<string, IconMapping> = {
  "package.json": { id: "npm", kind: "config" },
  "package-lock.json": { id: "npm", kind: "config" },
  "tsconfig.json": { id: "tsconfig", kind: "config" },
  dockerfile: { id: "docker", kind: "config" },
  makefile: { id: "makefile", kind: "config" },
  license: { id: "license", kind: "doc" },
  ".gitignore": { id: "git", kind: "config" },
  ".gitattributes": { id: "git", kind: "config" },
  ".env": { id: "env", kind: "config" },
  ".npmrc": { id: "npm", kind: "config" },
  ".editorconfig": { id: "editorconfig", kind: "config" },
}

/**
 * Compound extensions, checked longest-first so `.test.mts` wins over `.mts`.
 * A compound only matches when characters remain before it — `.test.mts` as a
 * whole basename is a dotfile named `test.mts`, not an unnamed test.
 */
const COMPOUND_EXTENSION_TABLE: Record<string, IconMapping> = {
  "test.ts": { id: "test", kind: "code" },
  "test.tsx": { id: "test", kind: "code" },
  "test.mts": { id: "test", kind: "code" },
  "test.js": { id: "test", kind: "code" },
  "test.mjs": { id: "test", kind: "code" },
  "spec.ts": { id: "test", kind: "code" },
  "spec.tsx": { id: "test", kind: "code" },
  "spec.js": { id: "test", kind: "code" },
  "d.ts": { id: "typescript-declaration", kind: "code" },
  "d.mts": { id: "typescript-declaration", kind: "code" },
  "stories.ts": { id: "storybook", kind: "code" },
  "stories.tsx": { id: "storybook", kind: "code" },
  "config.ts": { id: "config", kind: "config" },
  "config.js": { id: "config", kind: "config" },
  "config.mjs": { id: "config", kind: "config" },
  "tar.gz": { id: "archive", kind: "archive" },
  "tar.bz2": { id: "archive", kind: "archive" },
  "tar.xz": { id: "archive", kind: "archive" },
}

const COMPOUND_EXTENSIONS_LONGEST_FIRST = Object.keys(
  COMPOUND_EXTENSION_TABLE,
).sort((a, b) => b.length - a.length)

const EXTENSION_TABLE: Record<string, IconMapping> = {
  ts: { id: "typescript", kind: "code" },
  tsx: { id: "typescript", kind: "code" },
  mts: { id: "typescript", kind: "code" },
  cts: { id: "typescript", kind: "code" },
  js: { id: "javascript", kind: "code" },
  jsx: { id: "javascript", kind: "code" },
  mjs: { id: "javascript", kind: "code" },
  cjs: { id: "javascript", kind: "code" },
  py: { id: "python", kind: "code" },
  rs: { id: "rust", kind: "code" },
  go: { id: "go", kind: "code" },
  rb: { id: "ruby", kind: "code" },
  php: { id: "php", kind: "code" },
  java: { id: "java", kind: "code" },
  kt: { id: "kotlin", kind: "code" },
  swift: { id: "swift", kind: "code" },
  c: { id: "c", kind: "code" },
  h: { id: "c", kind: "code" },
  cpp: { id: "cpp", kind: "code" },
  hpp: { id: "cpp", kind: "code" },
  cs: { id: "csharp", kind: "code" },
  sh: { id: "shell", kind: "code" },
  ps1: { id: "powershell", kind: "code" },
  sql: { id: "sql", kind: "code" },
  html: { id: "html", kind: "markup" },
  htm: { id: "html", kind: "markup" },
  xml: { id: "xml", kind: "markup" },
  css: { id: "css", kind: "style" },
  scss: { id: "sass", kind: "style" },
  sass: { id: "sass", kind: "style" },
  less: { id: "less", kind: "style" },
  json: { id: "json", kind: "data" },
  jsonc: { id: "json", kind: "data" },
  ndjson: { id: "json", kind: "data" },
  yaml: { id: "yaml", kind: "data" },
  yml: { id: "yaml", kind: "data" },
  toml: { id: "toml", kind: "data" },
  csv: { id: "table", kind: "data" },
  tsv: { id: "table", kind: "data" },
  md: { id: "markdown", kind: "doc" },
  mdx: { id: "markdown", kind: "doc" },
  txt: { id: "text", kind: "doc" },
  pdf: { id: "pdf", kind: "doc" },
  png: { id: "image", kind: "image" },
  jpg: { id: "image", kind: "image" },
  jpeg: { id: "image", kind: "image" },
  gif: { id: "image", kind: "image" },
  webp: { id: "image", kind: "image" },
  avif: { id: "image", kind: "image" },
  bmp: { id: "image", kind: "image" },
  ico: { id: "image", kind: "image" },
  svg: { id: "svg", kind: "image" },
  mp4: { id: "video", kind: "media" },
  mov: { id: "video", kind: "media" },
  webm: { id: "video", kind: "media" },
  mp3: { id: "audio", kind: "media" },
  wav: { id: "audio", kind: "media" },
  ogg: { id: "audio", kind: "media" },
  m4a: { id: "audio", kind: "media" },
  zip: { id: "archive", kind: "archive" },
  gz: { id: "archive", kind: "archive" },
  tgz: { id: "archive", kind: "archive" },
  tar: { id: "archive", kind: "archive" },
  rar: { id: "archive", kind: "archive" },
  "7z": { id: "archive", kind: "archive" },
  env: { id: "env", kind: "config" },
  ini: { id: "config", kind: "config" },
  conf: { id: "config", kind: "config" },
  cfg: { id: "config", kind: "config" },
  lock: { id: "lock", kind: "config" },
}

/** Last path segment, tolerating both `/` and `\` and trailing separators. */
export function getFileBasename(filePath: string): string {
  if (typeof filePath !== "string") return ""
  let end = filePath.length
  while (end > 0) {
    const character = filePath[end - 1]
    if (character !== "/" && character !== "\\") break
    end -= 1
  }
  if (end === 0) return ""
  let start = end
  while (start > 0) {
    const character = filePath[start - 1]
    if (character === "/" || character === "\\") break
    start -= 1
  }
  return filePath.slice(start, end)
}

function unknownIdentity(extension: string, isDotfile: boolean): FileIconIdentity {
  return {
    id: UNKNOWN_FILE_ICON_ID,
    kind: "unknown",
    extension,
    isDotfile,
    matchedBy: "none",
    known: false,
  }
}

export function getFileIconIdentity(filePath: string): FileIconIdentity {
  const basename = getFileBasename(filePath)
  if (basename.length === 0) return unknownIdentity("", false)

  const lowered = basename.toLowerCase()
  const isDotfile = lowered.startsWith(".")

  const byFilename = FILENAME_TABLE[lowered]
  if (byFilename) {
    return {
      id: byFilename.id,
      kind: byFilename.kind,
      extension: extractExtension(lowered, isDotfile),
      isDotfile,
      matchedBy: "filename",
      known: true,
    }
  }

  for (const compound of COMPOUND_EXTENSIONS_LONGEST_FIRST) {
    const suffix = `.${compound}`
    if (lowered.length > suffix.length && lowered.endsWith(suffix)) {
      const mapping = COMPOUND_EXTENSION_TABLE[compound]
      if (!mapping) continue
      return {
        id: mapping.id,
        kind: mapping.kind,
        extension: compound,
        isDotfile,
        matchedBy: "compound-extension",
        known: true,
      }
    }
  }

  const extension = extractExtension(lowered, isDotfile)
  if (extension.length === 0) return unknownIdentity("", isDotfile)

  const byExtension = EXTENSION_TABLE[extension]
  if (!byExtension) return unknownIdentity(extension, isDotfile)

  return {
    id: byExtension.id,
    kind: byExtension.kind,
    extension,
    isDotfile,
    matchedBy: "extension",
    known: true,
  }
}

/**
 * Dotfiles: a leading dot starts the NAME. `.gitignore` has no extension;
 * `.eslintrc.json` has `json`.
 */
function extractExtension(loweredBasename: string, isDotfile: boolean): string {
  const dotIndex = loweredBasename.lastIndexOf(".")
  if (dotIndex <= 0) return ""
  if (isDotfile && dotIndex === 0) return ""
  const extension = loweredBasename.slice(dotIndex + 1)
  return extension
}
