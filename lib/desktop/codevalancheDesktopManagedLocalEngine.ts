import { rm } from "node:fs/promises"

import {
  resolveCodevalancheManagedLocalEnginePaths,
  resolveCodevalancheManagedLocalEnginePort,
} from "./local-models/codevalancheDesktopManagedLocalEngineConfig.ts"
import {
  getCodevalancheManagedLocalEngineCatalogDownloadableModels,
  listCodevalancheManagedLocalEngineModels,
} from "./local-models/codevalancheDesktopManagedLocalEngineModelStore.ts"
import { isCodevalancheManagedLocalEngineEndpointTrusted } from "./local-models/server/index.ts"
import { sendCodevalancheDesktopLocalAiRuntimeAction } from "./local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import {
  assertCodevalancheManagedLocalEngineGpuBackend,
} from "./local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts"
import {
  buildCodevalancheManagedLocalEngineSidecarEnv,
  isCodevalancheManagedLocalEngineSidecarRunning,
  maybeStartCodevalancheManagedLocalEngineSidecar,
  reclaimCodevalancheManagedLocalEngineStaleLock,
  type CodevalancheManagedLocalEngineLockReclamation,
} from "./codevalancheDesktopManagedLocalEngineSidecar.ts"
import { describeCodevalancheManagedLocalEngineLockOwnership } from "./local-models/codevalancheDesktopManagedLocalEngineTrust.ts"
import {
  buildCodevalancheManagedLocalEngineStatus,
  getManagedEngineState,
} from "./local-models/codevalancheDesktopManagedLocalEngineState.ts"
import type { CodevalancheManagedEngineStatus } from "./codevalancheDesktopManagedLocalEngineTypes.ts"

export { getCodevalancheManagedLocalEngineModelRemoteInfo } from "./local-models/codevalancheDesktopManagedLocalEngineRemoteInfo.ts"
export {
  CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES,
  buildCodevalancheEngineArchitectureUnavailableReason,
  isCodevalancheEngineArchitectureRunnable,
} from "./local-models/codevalancheDesktopManagedLocalEngineArchitecture.ts"
export {
  resolveCodevalancheManagedLocalEnginePaths,
  resolveCodevalancheManagedLocalEnginePort,
}
export {
  getCodevalancheManagedLocalEngineCatalogDownloadableModels,
  listCodevalancheManagedLocalEngineModels,
}
export { buildCodevalancheManagedLocalEngineSidecarEnv }
export { assertCodevalancheManagedLocalEngineGpuBackend }
export { isCodevalancheManagedLocalEngineEndpointTrusted }
export type { CodevalancheManagedEngineRemoteModelInfo } from "./codevalancheDesktopManagedLocalEngineTypes.ts"

export async function ensureCodevalancheManagedLocalEngineStarted(): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  if (state.externalServerAvailable) {
    if (await isCodevalancheManagedLocalEngineEndpointTrusted()) return buildCodevalancheManagedLocalEngineStatus(null)
    state.externalServerAvailable = false
  }
  if (state.startPromise) return state.startPromise
  state.startPromise = startCodevalancheManagedLocalEngine()
  try {
    return await state.startPromise
  } finally {
    state.startPromise = null
  }
}

export async function getCodevalancheManagedLocalEngineStatus(): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  if (state.externalServerAvailable) {
    if (await isCodevalancheManagedLocalEngineEndpointTrusted()) return buildCodevalancheManagedLocalEngineStatus(null)
    state.externalServerAvailable = false
  }
  if (!state.externalServerAvailable) {
    return buildCodevalancheManagedLocalEngineStatus("Codevalanche Local AI Engine is not running.")
  }
  return buildCodevalancheManagedLocalEngineStatus(null)
}

export async function uninstallCodevalancheManagedLocalEngine(): Promise<void> {
  const state = getManagedEngineState()
  if (await isCodevalancheManagedLocalEngineEndpointTrusted()) {
    const shutdown = await sendCodevalancheDesktopLocalAiRuntimeAction({ action: "shutdown" })
    if (!shutdown.ok) {
      throw new Error(shutdown.message || "The native engine control plane refused shutdown.")
    }
  // exitCode === null does NOT mean "running": a child terminated by a signal
  // reports null forever, which on Unix is the ordinary shutdown path. Item 24.
  } else if (isCodevalancheManagedLocalEngineSidecarRunning(state.sidecar)) {
    throw new Error("The native engine control plane is live but cannot be authenticated for shutdown.")
  }
  state.externalServerAvailable = false
  await rm(resolveCodevalancheManagedLocalEnginePaths().engineRoot, { recursive: true, force: true })
}

export type CodevalancheManagedLocalEngineRuntimeRefreshDependencies = {
  readonly isEndpointTrusted?: typeof isCodevalancheManagedLocalEngineEndpointTrusted
  readonly sendRuntimeAction?: typeof sendCodevalancheDesktopLocalAiRuntimeAction
  readonly ensureEngineStarted?: typeof ensureCodevalancheManagedLocalEngineStarted
}

/**
 * Stop-then-start the control plane so a newly activated runtime pack reaches it
 * — RC-1 / HANDOFF item 9.
 *
 * `CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE` is composed once, at spawn, into
 * engine-control's IMMUTABLE child environment, inside a try/catch whose catch is
 * empty — when the resolver refuses, the key is simply omitted. A control plane
 * started before the pack existed keeps that missing variable for its whole life,
 * so "pack activation alone is insufficient": the process must be replaced.
 *
 * This is deliberately NOT `restart_engine`, which never stops anything and just
 * calls `ensureCodevalancheManagedLocalEngineStarted()` (a no-op for a live
 * engine). It is also NOT `uninstallCodevalancheManagedLocalEngine`, which
 * deletes the engine root.
 *
 * Discipline:
 *  - the stop goes through the AUTHENTICATED /shutdown door — the app's own
 *    process, addressed by its own token, never by image name;
 *  - an engine that answers but cannot be authenticated is left alone and the
 *    restart fails loudly: it is not ours to kill;
 *  - a refused shutdown aborts, because starting a second control plane on the
 *    same port is worse than a failed restart;
 *  - the whole thing is single-flighted, so two rows installing the runtime at
 *    once tear the control plane down exactly once.
 */
export async function restartCodevalancheManagedLocalEngineForInferenceRuntime(
  deps: CodevalancheManagedLocalEngineRuntimeRefreshDependencies = {},
): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  if (state.restartPromise) return state.restartPromise
  state.restartPromise = runCodevalancheManagedLocalEngineRuntimeRefresh(deps)
  try {
    return await state.restartPromise
  } finally {
    state.restartPromise = null
  }
}

async function runCodevalancheManagedLocalEngineRuntimeRefresh(
  deps: CodevalancheManagedLocalEngineRuntimeRefreshDependencies,
): Promise<CodevalancheManagedEngineStatus> {
  const state = getManagedEngineState()
  const isTrusted = deps.isEndpointTrusted ?? isCodevalancheManagedLocalEngineEndpointTrusted
  const send = deps.sendRuntimeAction ?? sendCodevalancheDesktopLocalAiRuntimeAction
  const ensureStarted = deps.ensureEngineStarted ?? ensureCodevalancheManagedLocalEngineStarted

  if (await isTrusted()) {
    const shutdown = await send({ action: "shutdown" })
    if (!shutdown.ok) {
      throw new Error(
        shutdown.message || "The native engine control plane refused shutdown, so it was not replaced.",
      )
    }
  } else if (state.sidecar && state.sidecar.exitCode === null) {
    throw new Error(
      "The native engine control plane is live but cannot be authenticated, so it was not replaced.",
    )
  }

  // Without this, `ensureCodevalancheManagedLocalEngineStarted` returns the
  // cached status for an engine it believes is still up and no new process — and
  // therefore no new environment — is ever created.
  state.externalServerAvailable = false
  state.sidecar = null
  return ensureStarted()
}

async function startCodevalancheManagedLocalEngine(): Promise<CodevalancheManagedEngineStatus> {
  return maybeStartCodevalancheManagedLocalEngineSidecar(
    isCodevalancheManagedLocalEngineEndpointTrusted,
  )
}

export type CodevalancheManagedLocalEngineCrashRecovery = {
  readonly recovered: boolean
  readonly reclamation: CodevalancheManagedLocalEngineLockReclamation
  /** What to tell the user, in a sentence, whichever way it went. */
  readonly message: string
  /** Null on success; a typed refusal code otherwise. */
  readonly error: string | null
  readonly status: number
}

export type CodevalancheManagedLocalEngineCrashRecoveryDependencies = {
  readonly reclaimStaleLock?: typeof reclaimCodevalancheManagedLocalEngineStaleLock
  readonly isEndpointTrusted?: typeof isCodevalancheManagedLocalEngineEndpointTrusted
  readonly ensureEngineStarted?: typeof ensureCodevalancheManagedLocalEngineStarted
}

/**
 * Bring the local engine back after ITS OWN PROCESS died.
 *
 * WORKER2-ACCEPTANCE-E2E-20260903.md Case 4b: engine-control was killed by pid
 * and every product path back was a message TO THE PROCESS THAT DIED --
 * `start_model` and `recover_runtime` both answered 503, and engine.lock went
 * on naming the dead pid. Only `restart_engine`, which a user has to find and
 * choose, worked. "The action whose name says recovery" did not recover.
 *
 * This is the other half: when nothing answers, the engine is not a runtime that
 * needs recovering, it is a process that is gone. Reclaim its lock -- only on
 * PROOF the owner is gone, never on the lock's age -- and start a replacement.
 *
 * Refuses out loud rather than guessing: a lock whose owner might still be alive
 * is left exactly where it is, and the refusal names which of the two reasons it
 * was (a live pid that will not identify itself, or liveness that could not be
 * determined at all).
 */
export async function recoverCodevalancheManagedLocalEngineAfterCrash(
  deps: CodevalancheManagedLocalEngineCrashRecoveryDependencies = {},
): Promise<CodevalancheManagedLocalEngineCrashRecovery> {
  const reclaim = deps.reclaimStaleLock ?? reclaimCodevalancheManagedLocalEngineStaleLock
  const isTrusted = deps.isEndpointTrusted ?? isCodevalancheManagedLocalEngineEndpointTrusted
  const ensureStarted = deps.ensureEngineStarted ?? ensureCodevalancheManagedLocalEngineStarted

  const reclamation = await reclaim({ isEndpointTrusted: isTrusted })
  if (!reclamation.spawnable) {
    return {
      recovered: false,
      reclamation,
      message: describeCodevalancheManagedLocalEngineLockOwnership(reclamation.ownership),
      // 409, not 503: the request is fine and the engine is not merely "try
      // again later" -- something else owns the lock, and only a person can
      // decide what happens to it.
      status: 409,
      error: "codevalanche_local_engine_lock_owner_unresolved",
    }
  }

  // The state cache believes in an engine that is gone; without clearing it,
  // ensureCodevalancheManagedLocalEngineStarted can return that belief
  // instead of a process.
  const state = getManagedEngineState()
  state.externalServerAvailable = false
  state.sidecar = null

  try {
    const status = await ensureStarted()
    if (!status.available) {
      return {
        recovered: false,
        reclamation,
        message: status.error ?? "The Codevalanche local engine did not start.",
        status: 503,
        error: "codevalanche_local_engine_unreachable",
      }
    }
  } catch (error) {
    return {
      recovered: false,
      reclamation,
      message: error instanceof Error ? error.message : "The Codevalanche local engine did not start.",
      status: 503,
      error: "codevalanche_local_engine_unreachable",
    }
  }

  return {
    recovered: true,
    reclamation,
    message: reclamation.reclaimed
      ? "The Codevalanche local engine had stopped; its stale lock was reclaimed and it was restarted. Start the model to use it again."
      : "The Codevalanche local engine was restarted. Start the model to use it again.",
    status: 200,
    error: null,
  }
}
