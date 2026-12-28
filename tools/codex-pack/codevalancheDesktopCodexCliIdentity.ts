/** Bundled byte identity and shared tuple contract; no resolver/state imports. */
export const CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION = "0.179.0"

export const CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET = {
  // Codevalanche ships this release as a Win32 x64 desktop runtime. Do not
  // relabel older cross-platform hashes as 0.179.0: an unmeasured target
  // must fail closed until its own package closure is qualified.
  "win32:x64": "a6820f2e507da17ca63f7d27b0ab1dae8481895f99f8f3192924c6c0fddd2213",
} as const satisfies Readonly<Record<string, string>>

export function resolveCodevalancheDesktopCodexCliTrustedCliSha256(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): string | null {
  return CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET[
    `${platform}:${arch}` as keyof typeof CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET
  ] ?? null
}

export type CodevalancheDesktopCodexCliTrustedRuntime = {
  readonly executablePath: string
  readonly sha256: string
  readonly version: string
  readonly source: "active-pack" | "bundled"
  readonly fallbackReason?: "runtime_pack_verification_failed"
}

