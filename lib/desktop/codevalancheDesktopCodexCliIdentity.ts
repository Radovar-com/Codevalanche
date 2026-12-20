/** Bundled byte identity and shared tuple contract; no resolver/state imports. */
export const CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION = "0.156.1"

export const CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET = {
  // Codevalanche ships this release as a Win32 x64 desktop runtime. Do not
  // relabel older cross-platform hashes as 0.156.1: an unmeasured target
  // must fail closed until its own package closure is qualified.
  "win32:x64": "70bcb05f9bf1a4e7306edd0cd1b57d02af3267ad02a34b26f45c8c4bb20a3301",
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

