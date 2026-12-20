/**
 * The client-safe half of the inference-runtime contract.
 *
 * `codevalancheDesktopLocalAiInferenceRuntime.ts` resolves the signed pack state
 * from disk and therefore imports the llama-server binary resolution, which
 * reads the filesystem. Studio components (the Local AI section helpers) only
 * need the constants, the types and the two pure helpers below, so they live
 * here without any Node built-in on the import path: a client chunk that pulls
 * `node:fs` breaks `next build` ("the chunking context does not support
 * external modules"), measured 2026-09-03 on the first unified build.
 */

import type { CodevalancheManagedLlamaServerExecutableCandidate } from "./codevalancheDesktopLlamaServerBinaryResolution.ts"

/**
 * The one approved llama pack. A LITERAL, never composed from a platform tuple:
 * the runtime-packs route validates against a fixed allowlist, and a composed id
 * that drifts from it would fail as "not approved" at install time instead of
 * here.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID = "llama-cpp-vulkan-x64"

/** The typed code the Rust control plane returns when it has no llama-server. */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR =
  "codevalanche_llama_server_executable_missing"

export type CodevalancheDesktopLocalAiInferenceRuntimeStatus =
  /** A verified executable is resolvable right now. */
  | "ready"
  /** This platform has a pinned distribution, but no verified pack is active. */
  | "missing"
  /** No llama.cpp distribution is pinned for this platform/arch at all. */
  | "unsupported"

export type CodevalancheDesktopLocalAiInferenceRuntimeState = {
  readonly engineVersion?: string | null
  readonly status: CodevalancheDesktopLocalAiInferenceRuntimeStatus
  /** The pack the user would install; `null` when there is nothing to offer. */
  readonly packId: string | null
  /** True only when an approved pack exists AND is not already active. */
  readonly installable: boolean
  readonly entrypointPath: string | null
  readonly reason: string | null
  /** Every place that was looked at, so a refusal is never a mystery. */
  readonly candidates: readonly CodevalancheManagedLlamaServerExecutableCandidate[]
}

/**
 * Recognizes the engine's runtime-missing refusal wherever it surfaces: as a
 * bare code from `/api/runtime/start`, or embedded in the Anthropic/OpenAI
 * facade envelopes, which prefix it to a sentence.
 */
export function isCodevalancheDesktopLocalAiInferenceRuntimeMissingError(
  code: string | null | undefined,
): boolean {
  if (typeof code !== "string" || code.length === 0) return false
  return code.includes(CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR)
}

/** The exact body `/api/codevalanche-desktop/runtime-packs` accepts. */
export function buildCodevalancheDesktopLocalAiInferenceRuntimeInstallRequest(): {
  readonly action: "install"
  readonly packId: string
} {
  return { action: "install", packId: CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID }
}
