/**
 * The INFERENCE runtime's own state — RC-1 / HANDOFF item 9.
 *
 * Codevalanche has two independent runtimes and the product used to conflate
 * them:
 *
 *  - the CONTROL PLANE (`codevalanche-engine-control.exe`) answers HTTP, lists
 *    models and supervises loads. It is bundled and always present.
 *  - the INFERENCE runtime (`llama-server.exe`) actually runs a model. On
 *    Windows the installer ships `--without-llama-server` on purpose and the
 *    binary arrives as a SIGNED on-demand runtime pack.
 *
 * `status.engine.available` is set purely because `GET <baseUrl>/api/tags`
 * returned 2xx, so the Runtime tab printed "Engine Running · llama.cpp b10453"
 * with 0 instances while nothing could start. Meanwhile every Start went to
 * /api/runtime/start and came back, after 3-14 s, as
 * `503 codevalanche_llama_server_executable_missing`, and no surface in the
 * product ever installed the approved pack.
 *
 * This module answers "can this PC infer?" from the SIGNED PACK STATE ALONE. It
 * performs no HTTP, starts no process and never consults control-plane liveness,
 * so a caller can publish it beside — and independently of — engine status.
 *
 * It also does not install anything: installation stays behind the existing
 * authenticated `/api/codevalanche-desktop/runtime-packs` route, which owns the
 * consent and the verified activation. This module only names the literal
 * approved pack and shapes that route's request.
 */

import {
  CodevalancheManagedLlamaServerExecutableUnavailableError,
  resolveCodevalancheManagedLlamaServerExecutable,

} from "../codevalancheDesktopLlamaServerBinaryResolution.ts"

export {
  CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID,
  CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR,
  isCodevalancheDesktopLocalAiInferenceRuntimeMissingError,
  buildCodevalancheDesktopLocalAiInferenceRuntimeInstallRequest,
  type CodevalancheDesktopLocalAiInferenceRuntimeStatus,
  type CodevalancheDesktopLocalAiInferenceRuntimeState,
} from "../codevalancheDesktopLocalAiInferenceRuntimeContract.ts"
import { resolveCodevalancheRuntimePackById } from "../../ai/runtimePackRegistry.ts"
import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import path from "node:path"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID,
  type CodevalancheDesktopLocalAiInferenceRuntimeState,
} from "../codevalancheDesktopLocalAiInferenceRuntimeContract.ts"

export type CodevalancheDesktopLocalAiInferenceRuntimeOptions = {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly resourcesPath?: string
  readonly runtimePackStateRoot?: string
}

/**
 * The signed runtime-pack state, resolved from disk only.
 *
 * `resolveCodevalancheManagedLlamaServerExecutable` is the single authority on
 * where a llama-server may come from, and it already re-verifies the descriptor
 * signature, the pointer and every payload member before returning a path — so
 * this reuses it rather than re-implementing the trust chain, and reads its
 * typed refusal to tell "not installed yet" apart from "not available here".
 */
export function resolveCodevalancheDesktopLocalAiInferenceRuntimeState(
  options: CodevalancheDesktopLocalAiInferenceRuntimeOptions = {},
): CodevalancheDesktopLocalAiInferenceRuntimeState {
  try {
    const entrypointPath = resolveCodevalancheManagedLlamaServerExecutable({
      ...(options.env ? { env: options.env } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.arch ? { arch: options.arch } : {}),
      ...(options.resourcesPath ? { resourcesPath: options.resourcesPath } : {}),
      ...(options.runtimePackStateRoot ? { runtimePackStateRoot: options.runtimePackStateRoot } : {}),
    })
    return {
      status: "ready",
      engineVersion: (() => {
        try {
        const active = resolveCodevalancheRuntimePackById(CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID, {
          stateRoot: options.runtimePackStateRoot ?? resolveCodevalancheManagedLocalEnginePaths(options.env).userDataRoot,
          resourcesPath: options.resourcesPath,
        })
        return active && path.resolve(active.entrypointPath) === path.resolve(entrypointPath) ? active.descriptor.engineVersion : null
        } catch { return null } // Missing optional version metadata never changes runtime availability.
      })(),
      packId: CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID,
      installable: false,
      entrypointPath,
      reason: null,
      candidates: [],
    }
  } catch (error) {
    const candidates =
      error instanceof CodevalancheManagedLlamaServerExecutableUnavailableError ? error.candidates : []
    // A `platform` candidate means no distribution is pinned for this target at
    // all: there is no pack to offer, and presenting an Install action would be
    // a promise the product cannot keep.
    const unsupported = candidates.some((candidate) => candidate.source === "platform")
    const runtimePackCandidate = candidates.find((candidate) => candidate.source === "runtime-pack")
    const reason =
      runtimePackCandidate?.reason ??
      candidates.find((candidate) => candidate.source === "platform" || candidate.source === "packaged")?.reason ??
      (error instanceof Error ? error.message : String(error))

    if (unsupported) {
      return { status: "unsupported", packId: null, installable: false, entrypointPath: null, reason, candidates }
    }
    return {
      status: "missing",
      packId: CODEVALANCHE_DESKTOP_LOCAL_AI_LLAMA_RUNTIME_PACK_ID,
      // Only the runtime-pack platform (win32-x64) can be repaired by installing
      // a pack; a Darwin packaged-payload failure is a broken install, not a
      // missing download.
      installable: runtimePackCandidate !== undefined,
      entrypointPath: null,
      reason,
      candidates,
    }
  }
}
