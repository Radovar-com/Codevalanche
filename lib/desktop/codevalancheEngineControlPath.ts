import { getEnvironment } from '../config/environment.ts'
/**
 * Where the Rust control plane's executable may come from, in order.
 *
 * ONE list, shared, for the same reason `codevalancheKernelHostPath.ts` exists: two
 * private copies of "where is this binary" drifted apart, and the copy in
 * `codevalancheDesktopRustRegistryClient.ts` was wrong on TWO axes at once.
 *
 *   - it looked in `<resourcesPath>/native/`, but electron-builder stages this
 *     package to `runtime/engine-control/` (`native/` is where the DOWNLOADER
 *     lands, which is almost certainly where the path was copied from). That
 *     candidate could therefore never match — on Windows either.
 *   - it hardcoded `codevalanche-engine-control.exe`, while cargo emits a bare name
 *     everywhere except Windows. That candidate could never match on macOS.
 *
 * With no env override both were dead on a macOS dev checkout, so every Local
 * AI registry mutation refused `registry_writer_unavailable` even with the
 * binary built — and the refusal named no path, so it could not be diagnosed.
 *
 * Every candidate is NAMED in the answer. Nothing is guessed: a resolver that
 * silently substitutes a neighbour is how a claim about which binary ran stops
 * being true.
 */

import { existsSync } from "node:fs"
import path from "node:path"

import { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV } from "./codevalancheDesktopSidecarLaunchEnvironment.ts"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

export { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV }

/**
 * The filename cargo emits for this crate on a given platform. Injectable so
 * both platforms can be tested from either host — a resolver that can only be
 * checked on the machine that runs it is a resolver nobody checks.
 */
export function codevalancheEngineControlBinaryName(
  platform: NodeJS.Platform = process.platform,
): string {
  return codevalancheDesktopPlatform(platform).executableName("codevalanche-engine-control")
}

export type CodevalancheEngineControlExecutableResolution = {
  readonly executable: string | null
  /** Every path considered, in order, so a refusal can say what it looked at. */
  readonly searched: readonly string[]
}

export function resolveCodevalancheEngineControlExecutable(
  env: NodeJS.ProcessEnv = getEnvironment(),
  options: {
    readonly platform?: NodeJS.Platform
    readonly resourcesPath?: string
    readonly cwd?: string
    readonly exists?: (candidate: string) => boolean
  } = {},
): CodevalancheEngineControlExecutableResolution {
  const platform = options.platform ?? process.platform
  const cwd = options.cwd ?? process.cwd()
  const fileExists = options.exists ?? existsSync
  // These route modules run in the NEXT SIDECAR, where `process.resourcesPath`
  // does not exist — which is why the main process projects the packaged root
  // into the environment. Reading both means the packaged candidate is
  // reachable from either process rather than only from Electron's main.
  const resourcesPath = options.resourcesPath
    ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    ?? env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
  const binaryName = codevalancheEngineControlBinaryName(platform)

  const candidates = [
    // An explicit declaration is returned VERBATIM and first: the host named
    // this file, and rewriting what it named would be Codevalanche overruling it.
    env[CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE_ENV]?.trim() || null,
    resourcesPath ? path.join(resourcesPath, "runtime", "engine-control", binaryName) : null,
    path.join(/*turbopackIgnore: true*/ cwd, "desktop", "native", "rust", "engine-host", "target", "release", binaryName),
    // A debug build is a legitimate developer state. Searching only `release`
    // is how "I built it and Codevalanche still says it is missing" happens.
    path.join(/*turbopackIgnore: true*/ cwd, "desktop", "native", "rust", "engine-host", "target", "debug", binaryName),
  ].filter((candidate): candidate is string => Boolean(candidate))

  return {
    executable: candidates.find((candidate) => fileExists(candidate)) ?? null,
    searched: candidates,
  }
}
