import { getEnvironment } from '../config/environment.ts'
/**
 * codevalancheDesktopLlamaServerBinaryResolution.ts
 *
 * THE ONE RESOLVER for the llama-server executable. Until this existed, both
 * consumers (`codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts` and
 * `codevalancheDesktopRustEngineHostLauncher.ts`) read
 * `CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE` and refused when it was unset —
 * correct in a dev checkout, but a PACKAGED app ships the binary at
 * `resources/runtime/llama-server/llama-server.exe` (staged with a per-file
 * sha256 manifest by scripts/prepare-codevalanche-engine-host-package.mjs) and must
 * reach it WITHOUT hand-set environment.
 *
 * RESOLUTION ORDER, most explicit first:
 *   1. `CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE` — the operator's explicit
 *      statement, returned VERBATIM (trimmed). It is deliberately NOT
 *      existence- or hash-checked here: both consumers historically trusted
 *      the declaration and failed at spawn, and an operator override that
 *      this module second-guessed would change the seam's refusal semantics.
 *   2. `<resourcesPath>/runtime/llama-server/<target entrypoint>` — accepted
 *      ONLY when the canonical target manifest and complete regular-file
 *      closure re-hash to the pinned distribution descriptor.
 *   3. A TYPED refusal naming every candidate and why it did not resolve.
 *      Nothing is guessed, because a guessed inference binary is an
 *      unreviewed binary.
 *
 * The staging gate, packaged verifier, and this resolver share the same
 * complete-closure verifier. A missing/tampered dylib, licence, manifest, or
 * extra entry refuses before any third-party code can execute.
 */

import path from "node:path"

import { CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV } from "./local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts"
import {
  codevalancheLlamaServerDistributionDescriptor,
  type CodevalancheLlamaServerDistributionDescriptor,
} from "./codevalancheDesktopLlamaServerDistribution.ts"
import { verifyCodevalancheLlamaServerPackage } from "./codevalancheDesktopLlamaServerPackageVerification.ts"
import { resolveCodevalancheRuntimePackById } from "../ai/runtimePackRegistry.ts"

/**
 * Compatibility exports for the Windows package identity, kept EQUAL to the staging side
 * (`CODEVALANCHE_LLAMA_SERVER_PACKAGE` in scripts/prepare-codevalanche-engine-host-package.mjs)
 * by a pin in tests/codevalanche-desktop-llama-server-binary-resolution.test.mts —
 * two spellings of one contract that drift is how a shipped binary stops
 * resolving.
 */
export const CODEVALANCHE_LLAMA_SERVER_PACKAGE_SCHEMA = "codevalanche.llama-server.package@2"
export const CODEVALANCHE_LLAMA_SERVER_PACKAGE_MANIFEST_FILE = "codevalanche-llama-server-package.json"
export const CODEVALANCHE_LLAMA_SERVER_EXE_FILE = "llama-server.exe"

/**
 * Which llama.cpp distribution this repository actually pins, per platform.
 *
 * Filenames come from the immutable target descriptor, never from a guessed
 * suffix. Today only win32-x64/Vulkan and darwin-arm64/Metal are admitted.
 */
export type CodevalancheManagedLlamaServerDistributionTarget =
  | { readonly available: true; readonly exeFile: string }
  | { readonly available: false; readonly reason: "no_pinned_distribution" }

export function codevalancheManagedLlamaServerDistributionTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CodevalancheManagedLlamaServerDistributionTarget {
  const descriptor = codevalancheLlamaServerDistributionDescriptor(platform, arch)
  return descriptor
    ? { available: true, exeFile: descriptor.package.entrypoint }
    : { available: false, reason: "no_pinned_distribution" }
}

/** One candidate the resolver considered, with why it did not resolve. */
export type CodevalancheManagedLlamaServerExecutableCandidate = {
  readonly source: "env" | "runtime-pack" | "packaged" | "platform"
  readonly path: string
  readonly reason: string
}

export class CodevalancheManagedLlamaServerExecutableUnavailableError extends Error {
  readonly code = "codevalanche_managed_llama_server_executable_unavailable"
  readonly candidates: readonly CodevalancheManagedLlamaServerExecutableCandidate[]
  constructor(candidates: readonly CodevalancheManagedLlamaServerExecutableCandidate[]) {
    super(
      "Codevalanche cannot start llama-server: no executable is configured and no verified active runtime pack "
        + `is available. Set ${CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV} to an operator-managed absolute `
        + "path or explicitly install the signed llama runtime pack while online. Candidates, in resolution order:\n"
        + candidates.map((candidate) => `  - [${candidate.source}] ${candidate.path}: ${candidate.reason}`).join("\n")
        + "\nNothing is guessed, because a guessed inference binary is an unreviewed binary.",
    )
    this.candidates = candidates
  }
}

/**
 * Resolves the llama-server executable: explicit env declaration, then the
 * hash-verified packaged binary, then the typed refusal above. Every candidate
 * appears in the refusal so "it did not find it" is never a mystery.
 */
export function resolveCodevalancheManagedLlamaServerLaunchIdentity(
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly resourcesPath?: string
    readonly platform?: NodeJS.Platform
    readonly arch?: string
    readonly distribution?: CodevalancheLlamaServerDistributionDescriptor
    readonly runtimePackStateRoot?: string
  } = {},
): { readonly executablePath: string; readonly runtimePackActivationPath: string | null } {
  const env = options.env ?? getEnvironment()
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const candidates: CodevalancheManagedLlamaServerExecutableCandidate[] = []

  // An explicit declaration wins on EVERY platform, and is returned verbatim.
  // A developer who built llama.cpp themselves named this file; refusing it
  // because no distribution is pinned would be Codevalanche inventing a policy
  // rather than reporting a missing artifact.
  const declared = (env[CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV] ?? "").trim()
  if (declared.length > 0) return { executablePath: declared, runtimePackActivationPath: null }
  candidates.push({
    source: "env",
    path: `$${CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE_ENV}`,
    reason: "not set",
  })

  // Where nothing is pinned, say so and stop. Searching a packaged directory
  // for a Windows filename on a Mac would report "packaged executable is
  // missing", which reads as a broken install rather than the truth: this
  // platform has no distribution to install.
  const distribution = options.distribution ?? codevalancheLlamaServerDistributionDescriptor(platform, arch)
  if (!distribution || distribution.platform !== platform || distribution.arch !== arch) {
    candidates.push({
      source: "platform",
      path: `${platform}-${arch}`,
      reason: `no pinned llama.cpp distribution for target ${platform}-${arch}`,
    })
    throw new CodevalancheManagedLlamaServerExecutableUnavailableError(candidates)
  }


  if (platform === "win32" && arch === "x64") {
    const stateRoot = options.runtimePackStateRoot ?? env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
    const active = resolveCodevalancheRuntimePackById(distribution.runtimePack.packId, {
      stateRoot,
      resourcesPath: options.resourcesPath,
    })
    if (active && stateRoot) return {
      executablePath: active.entrypointPath,
      runtimePackActivationPath: path.join(stateRoot, "runtime-packs", `active-${distribution.runtimePack.packId}.json`),
    }
    candidates.push({
      source: "runtime-pack",
      path: stateRoot
        ? path.join(stateRoot, "runtime-packs", `active-${distribution.runtimePack.packId}.json`)
        : "<userData>/runtime-packs",
      reason: stateRoot ? "no verified active runtime pack" : "this process has no runtime-pack state root",
    })
    throw new CodevalancheManagedLlamaServerExecutableUnavailableError(candidates)
  }

  const resourcesPath = options.resourcesPath
    ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    ?? env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
  if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
    const packageDir = path.join(resourcesPath, "runtime", "llama-server")
    const packagedExe = path.join(packageDir, distribution.package.entrypoint)
    const verdict = verifyCodevalancheLlamaServerPackage({ packageRoot: packageDir, distribution })
    if (verdict.ok) return { executablePath: packagedExe, runtimePackActivationPath: null }
    candidates.push({ source: "packaged", path: packagedExe, reason: verdict.reason })
  } else {
    candidates.push({
      source: "packaged",
      path: path.join("<resourcesPath>", "runtime", "llama-server", distribution.package.entrypoint),
      reason: "this process has no Electron resources path",
    })
  }

  throw new CodevalancheManagedLlamaServerExecutableUnavailableError(candidates)
}

/** Compatibility path-only projection; identity-aware control uses the same resolver. */
export function resolveCodevalancheManagedLlamaServerExecutable(
  options: Parameters<typeof resolveCodevalancheManagedLlamaServerLaunchIdentity>[0] = {},
): string {
  return resolveCodevalancheManagedLlamaServerLaunchIdentity(options).executablePath
}
