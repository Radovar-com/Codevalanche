/**
 * Per-invocation encoding for the pinned Codex CLI's native Python children.
 *
 * PowerShell 7 emits UTF-8 to native pipes, but Python 3.12 on Windows can
 * still decode those bytes as the legacy locale codec and corrupt a file.
 * Codex 0.156.1 supports shell_environment_policy.set; argv overrides apply
 * to its computed command environment without editing a user's config.
 *
 * This does not install a PowerShell prolog. Windows PowerShell 5.1 still
 * needs its own $OutputEncoding/file policy, and -Command still maps a native
 * nonzero exit to 1 unless the command explicitly propagates $LASTEXITCODE.
 */
export const CODEVALANCHE_CODEX_WINDOWS_UTF8_ENV = Object.freeze({
  PYTHONUTF8: "1",
  PYTHONIOENCODING: "utf-8",
})

const WINDOWS_ENCODING_ARGS: readonly string[] = Object.freeze([
  "-c", 'shell_environment_policy.set.PYTHONUTF8="1"',
  "-c", 'shell_environment_policy.set.PYTHONIOENCODING="utf-8"',
])
const NO_ENCODING_ARGS: readonly string[] = Object.freeze([])

/** Only Windows Codex launches need this locale-independent native codec. */
export function buildCodevalancheCodexWindowsEncodingArgs(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? WINDOWS_ENCODING_ARGS : NO_ENCODING_ARGS
}
