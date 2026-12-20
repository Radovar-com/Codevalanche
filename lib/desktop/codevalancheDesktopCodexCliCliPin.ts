import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, resolveCodevalancheDesktopCodexCliTrustedCliSha256, type CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliIdentity.ts"
export { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, CODEVALANCHE_DESKTOP_CODEX_CLI_TRUSTED_CLI_SHA256_BY_TARGET, resolveCodevalancheDesktopCodexCliTrustedCliSha256, type CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliIdentity.ts"
/**
 * The pinned official Codex CLI identity for native structured execution.
 *
 * Extracted from the retired wire-protocol contract when Codex CLI moved onto
 * a library wrapper: the version/SHA-256 pin belongs to the BINARY, not to any one
 * wire protocol, and both the direct CLI turn and the remaining discovery/status
 * surfaces verify the same identity before spawn.
 */

import { existsSync } from "node:fs"
import path from "node:path"
import { prepareCodevalancheRuntimePackById, resolveCodevalancheRuntimePackById, type CodevalancheRuntimePackResolution } from "../ai/runtimePackRegistry.ts"
import { resolveCodevalancheDesktopPackagedCodexExecutable } from "./codevalancheDesktopPackagedCodexExecutable.ts"
import { garbageCollectCodevalancheRuntimePacks } from "../ai/runtimePackGc.ts"
const startupKey = Symbol.for("codevalanche.runtime-packs.startup-gc.v1")
const startupOwners = globalThis as typeof globalThis & { [startupKey]?: Set<string> }
const startupStates = startupOwners[startupKey] ??= new Set<string>()

/**
 * #167: verifies the activated Codex pack this process would run, without
 * holding the event loop, so the synchronous resolution below finds it
 * verified (`prepareCodevalancheRuntimePackById`). An async caller about to
 * resolve awaits this first; the first resolution of a process was otherwise
 * ~3 s of synchronous work (an Authenticode PowerShell probe and a 457 MB
 * hash). Never rejects; whatever it answers, the resolution decides as before.
 */
export function prepareCodevalancheDesktopCodexCliTrustedRuntime(input: {
  readonly stateRoot?: string
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: NodeJS.Architecture
} = {}): Promise<boolean> {
  const platform = input.platform ?? process.platform
  const arch = input.arch ?? process.arch
  if (platform !== "win32" || arch !== "x64") return Promise.resolve(false)
  const stateRoot = input.stateRoot ?? process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  return prepareCodevalancheRuntimePackById("codex-cli-win32-x64", { stateRoot, resourcesPath: input.resourcesPath })
}

/** Capture once at admission; path, digest and version travel together to spawn. */
export function resolveCodevalancheDesktopCodexCliTrustedRuntime(input: {
  readonly stateRoot?: string
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: NodeJS.Architecture
  readonly deps?: {
    readonly resolveActivePack?: typeof resolveCodevalancheRuntimePackById
    readonly resolveBundledExecutable?: typeof resolveCodevalancheDesktopPackagedCodexExecutable
  }
} = {}): CodevalancheDesktopCodexCliTrustedRuntime | null {
  const platform = input.platform ?? process.platform
  const arch = input.arch ?? process.arch
  if (platform !== "win32" || arch !== "x64") return null
  const stateRoot = input.stateRoot ?? process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (stateRoot && !startupStates.has(stateRoot)) {
    const collected = garbageCollectCodevalancheRuntimePacks(stateRoot, "codex-cli-win32-x64")
    if (collected.ok) startupStates.add(stateRoot)
  }
  const active: CodevalancheRuntimePackResolution | null = (input.deps?.resolveActivePack ?? resolveCodevalancheRuntimePackById)("codex-cli-win32-x64", { stateRoot, resourcesPath: input.resourcesPath })
  if (active) {
    const entry = active.descriptor.payload.find(member => member.file === active.descriptor.entrypoint)
    if (entry) return Object.freeze({ executablePath: active.entrypointPath, sha256: entry.sha256, version: active.descriptor.engineVersion, source: "active-pack" })
  }
  const executablePath = (input.deps?.resolveBundledExecutable ?? resolveCodevalancheDesktopPackagedCodexExecutable)(input.resourcesPath)
  const sha256 = resolveCodevalancheDesktopCodexCliTrustedCliSha256(platform, arch)
  if (!executablePath || !sha256) return null
  const refusedActive = stateRoot && existsSync(/*turbopackIgnore: true*/ path.join(stateRoot, "runtime-packs", "active-codex-cli-win32-x64.json"))
  return Object.freeze({ executablePath, sha256, version: CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, source: "bundled", ...(refusedActive ? { fallbackReason: "runtime_pack_verification_failed" as const } : {}) })
}
