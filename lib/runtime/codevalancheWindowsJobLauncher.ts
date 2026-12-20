import { lstatSync, realpathSync } from "node:fs"
import path from "node:path"

const CODEVALANCHE_WINDOWS_JOB_LAUNCHER_ENV = "CODEVALANCHE_DESKTOP_CODEX_JOB_LAUNCHER"

type CodevalancheWindowsJobLauncherFailure =
  | "ambiguous"
  | "directory"
  | "missing"
  | "not_file"
  | "relative"
  | "symlink"

export type CodevalancheWindowsJobLauncherResolution =
  | { readonly ok: true; readonly executablePath: string }
  | { readonly ok: false; readonly reason: CodevalancheWindowsJobLauncherFailure }

/**
 * Resolves the already-packaged Codevalanche Job Object launcher without trusting
 * PATH or an ambient case-variant. The caller owns its provider-specific error
 * vocabulary; this module owns only physical launcher identity.
 */
export function resolveCodevalancheWindowsJobLauncher(
  env: Readonly<Record<string, string | undefined>>,
): CodevalancheWindowsJobLauncherResolution {
  const matches = Object.entries(env).filter(([key, value]) => (
    key.toLowerCase() === CODEVALANCHE_WINDOWS_JOB_LAUNCHER_ENV.toLowerCase()
    && typeof value === "string"
    && value.trim().length > 0
  ))
  if (matches.length === 0) return { ok: false, reason: "missing" }
  if (matches.length > 1) return { ok: false, reason: "ambiguous" }

  const rawPath = String(matches[0]![1]).trim()
  if (!path.isAbsolute(rawPath)) return { ok: false, reason: "relative" }
  const lexicalPath = path.resolve(rawPath)
  let lexicalStats: ReturnType<typeof lstatSync>
  let canonicalPath: string
  try {
    lexicalStats = lstatSync(lexicalPath)
    canonicalPath = realpathSync.native(lexicalPath)
  } catch {
    return { ok: false, reason: "missing" }
  }
  if (lexicalStats.isSymbolicLink()) return { ok: false, reason: "symlink" }
  if (!lexicalStats.isFile()) {
    return { ok: false, reason: lexicalStats.isDirectory() ? "directory" : "not_file" }
  }
  if (normalizeWindowsPathIdentity(canonicalPath) !== normalizeWindowsPathIdentity(lexicalPath)) {
    return { ok: false, reason: "symlink" }
  }

  const canonicalStats = lstatSync(canonicalPath)
  if (!canonicalStats.isFile() || canonicalStats.isSymbolicLink()) {
    return { ok: false, reason: "not_file" }
  }
  return { ok: true, executablePath: canonicalPath }
}

function normalizeWindowsPathIdentity(filePath: string): string {
  return path.resolve(filePath).replace(/^\\\\\?\\/, "").toLowerCase()
}
