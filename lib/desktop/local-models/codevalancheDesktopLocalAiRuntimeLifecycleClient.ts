import { readRuntimePage, readRuntimeChange, readShutdownReceipt } from "../../generated/contracts/engine-views.ts"

import {
  createCodevalancheOutboundFetch,
  type CodevalancheOutboundFetchInit,
} from "../../runtime/codevalancheOutboundHttpClient.ts"
import { resolveCodevalancheManagedLocalEngineBaseUrl } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { resolveCodevalancheManagedLocalEngineAuthHeaders } from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import type { CodevalancheManagedEngineRuntimeDiagnostics } from "../codevalancheDesktopManagedLocalEngineTypes.ts"
import { readLocalExecutionReceipt, type LocalExecutionReceipt } from "./localEngineExecutionReceipt.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

export type CodevalancheManagedEngineModelRuntimeStatus =
  | "installed_stopped"
  | "starting"
  | "ready"
  | "busy"
  | "stopping"
  | "error"
  | "recovery_required"
  /**
   * The engine did not answer this read in time, so nothing is known about the
   * model right now (D1, 14.1). It is NOT `installed_stopped`: a status read
   * that timed out is not evidence that the process stopped, and projecting one
   * as the other is how a load in progress came to be shown as a dead engine.
   */
  | "unknown"

type CodevalancheManagedEngineRuntimeSnapshot = {
  readonly executionReceipt?: LocalExecutionReceipt | null
  readonly status: CodevalancheManagedEngineModelRuntimeStatus
  readonly tag: string | null
  readonly modelLoaded: boolean
  readonly modelReady: boolean
  readonly activeRequests: number
  readonly generation: number
  readonly modelGeneration?: number | null
  readonly planVersion?: string | null
  readonly startedAt: string | null
  readonly readyAt: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly recoveryReason: string | null
  readonly diagnostics: CodevalancheManagedEngineRuntimeDiagnostics | null
  /** Capacity captured from the active child's applied plan, not an autotune estimate. */
  readonly contextWindowTokens?: number | null
  readonly kvCacheType?: string | null
  /**
   * Whether the ready model was planned from the planning inputs (the user's
   * Default context) that hold NOW. Only a ready model carries it, and only
   * from the status/start doors; `false` is the one value an agent run's
   * preparation acts on, by asking for a replanning start before it binds.
   */
  readonly planInputsCurrent?: boolean
}

export const CODEVALANCHE_LOCAL_ENGINE_RUNTIME_TIMEOUT_MS = 120_000
export const CODEVALANCHE_LOCAL_ENGINE_RUNTIME_STATUS_TIMEOUT_MS = 4_000

/**
 * What a Start that OUR clock cut short is called. The engine answers a Start
 * only after it has read the model and the model has loaded, and a 14-15 GB
 * file can take longer than `CODEVALANCHE_LOCAL_ENGINE_RUNTIME_TIMEOUT_MS`.
 * Our timeout then says nothing about the engine: it is still loading, and its
 * status door answers `starting` for the whole load. Treating it as an
 * unreachable engine ran the dead-engine recovery against a live, busy
 * process and showed "unavailable" next to a card that then turned Running
 * (QA, Windows, 1.1.19, Gemma 4 26B-A4B 14 GB).
 */
export const CODEVALANCHE_LOCAL_ENGINE_START_PENDING_CODE = "codevalanche_local_engine_start_pending"

/**
 * This module was recorded in the adoption ledger as a same-origin renderer
 * client that the door cannot serve. That was wrong, and checking it is one
 * line: every URL below is built from `resolveCodevalancheManagedLocalEngineBaseUrl()`,
 * which returns `http://127.0.0.1:<port>` — an ABSOLUTE loopback origin, not a
 * relative `/api/...` path. It is server-side egress to the managed engine and
 * belongs to the door's `loopback_runtime` class, which pins the address to the
 * loopback range before the socket opens.
 */
export type CodevalancheDesktopLocalAiRuntimeFetch = (
  url: string,
  init?: CodevalancheOutboundFetchInit,
) => Promise<Response>

const codevalancheLocalEngineRuntimeLoopbackFetch: CodevalancheDesktopLocalAiRuntimeFetch =
  createCodevalancheOutboundFetch("loopback_runtime")

/**
 * How this snapshot was obtained — three outcomes, deliberately distinct
 * (D1, 14.1):
 *
 * - `answered`: the engine replied and the snapshot is its own report.
 * - `timed_out`: the read hit `CODEVALANCHE_LOCAL_ENGINE_RUNTIME_STATUS_TIMEOUT_MS`
 *   with no reply. Nothing is known. A model may well be loading.
 * - `unavailable`: the engine is provably not answering — there is no local
 *   engine credential, the connection was refused, or the reply was an error.
 *
 * Only `unavailable` is evidence that the engine is not running. Callers that
 * conclude "stopped" must key off THIS, never off a bare timeout.
 */
export type CodevalancheDesktopLocalAiRuntimeStatusRead = "answered" | "timed_out" | "unavailable"

export type CodevalancheDesktopLocalAiRuntimeState = CodevalancheManagedEngineRuntimeSnapshot & {
  /**
   * False when the engine process is known NOT to have answered. Readiness is
   * only ever reported by the process that holds the weights, so an unreachable
   * engine means "stopped", never a remembered "ready".
   *
   * A read that merely ran out of time is not that knowledge: it leaves this
   * `true` with `statusRead: "timed_out"` and `status: "unknown"`, so a slow
   * answer cannot be read as a dead engine.
   */
  readonly engineReachable: boolean
  readonly statusRead: CodevalancheDesktopLocalAiRuntimeStatusRead
}

export type CodevalancheDesktopLocalAiRuntimeActionOutcome = {
  readonly ok: boolean
  readonly status: number
  readonly code: string | null
  readonly message: string | null
  readonly runtime: CodevalancheDesktopLocalAiRuntimeState
}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED: CodevalancheDesktopLocalAiRuntimeState = {
  status: "installed_stopped",
  tag: null,
  modelLoaded: false,
  modelReady: false,
  activeRequests: 0,
  generation: 0,
  startedAt: null,
  readyAt: null,
  error: null,
  recoveryReason: null,
  diagnostics: null,
  contextWindowTokens: null,
  kvCacheType: null,
  engineReachable: false,
  statusRead: "unavailable",
}

/**
 * What a status read that never came back projects. Nothing is asserted about
 * the model: not that it is stopped, not that it is ready, not that the engine
 * is gone. The engine answers `starting` for the whole of a load, and a client
 * that turned its own 4 s timeout into `installed_stopped` erased exactly that.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN: CodevalancheDesktopLocalAiRuntimeState = {
  ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
  status: "unknown",
  engineReachable: true,
  statusRead: "timed_out",
}

export function normalizeCodevalancheDesktopLocalAiRuntimeState(
  value: unknown,
  engineReachable: boolean,
  statusRead: CodevalancheDesktopLocalAiRuntimeStatusRead = engineReachable ? "answered" : "unavailable",
): CodevalancheDesktopLocalAiRuntimeState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, engineReachable, statusRead }
  }
  const record = value as Record<string, unknown>
  const status = readCodevalancheDesktopLocalAiRuntimeStatus(record.status)
  const modelReady = record.modelReady === true
  const loadedObservation = engineReachable && modelReady && (status === "ready" || status === "busy")
  const executionReceipt = loadedObservation ? readLocalExecutionReceipt(record.executionReceipt) : null
  const hasReceipt = record.executionReceipt !== undefined && record.executionReceipt !== null
  return {
    executionReceipt,
    status,
    tag: typeof record.tag === "string" ? record.tag : null,
    modelLoaded: record.modelLoaded === true,
    // Readiness cannot outlive reachability: a snapshot we could not fetch is
    // not evidence of a ready model.
    modelReady: engineReachable && modelReady,
    contextWindowTokens: executionReceipt?.observed.contextPerSlot
      ?? (!hasReceipt && loadedObservation && Number.isSafeInteger(record.contextWindowTokens) && (record.contextWindowTokens as number) > 0
        ? record.contextWindowTokens as number : null),
    kvCacheType: loadedObservation && typeof record.kvCacheType === "string" && record.kvCacheType.length > 0
      ? record.kvCacheType : null,
    activeRequests: typeof record.activeRequests === "number" && Number.isFinite(record.activeRequests)
      ? record.activeRequests
      : 0,
    generation: typeof record.generation === "number" && Number.isFinite(record.generation) ? record.generation : 0,
    ...(loadedObservation && Number.isSafeInteger(record.modelGeneration) && (record.modelGeneration as number) > 0 ? { modelGeneration: record.modelGeneration as number } : {}),
    ...(loadedObservation && typeof record.planInputsCurrent === "boolean" ? { planInputsCurrent: record.planInputsCurrent } : {}),
    ...(loadedObservation && typeof record.planVersion === "string" && /^[a-f0-9]{64}$/u.test(record.planVersion) ? { planVersion: record.planVersion } : {}),
    startedAt: typeof record.startedAt === "string" ? record.startedAt : null,
    readyAt: typeof record.readyAt === "string" ? record.readyAt : null,
    error: readCodevalancheDesktopLocalAiRuntimeError(record.error),
    recoveryReason: typeof record.recoveryReason === "string" ? record.recoveryReason : null,
    diagnostics: record.diagnostics && typeof record.diagnostics === "object" && !Array.isArray(record.diagnostics)
      ? record.diagnostics as CodevalancheManagedEngineRuntimeSnapshot["diagnostics"]
      : null,
    engineReachable,
    statusRead,
  }
}

function readCodevalancheDesktopLocalAiRuntimeStatus(value: unknown): CodevalancheManagedEngineModelRuntimeStatus {
  return value === "starting" ||
    value === "ready" ||
    value === "busy" ||
    value === "stopping" ||
    value === "error" ||
    value === "recovery_required"
    ? value
    : "installed_stopped"
}

function readCodevalancheDesktopLocalAiRuntimeError(value: unknown): { readonly code: string; readonly message: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.code !== "string" || typeof record.message !== "string") return null
  return { code: record.code, message: record.message }
}

export async function readCodevalancheDesktopLocalAiRuntimeState(
  fetchImpl: CodevalancheDesktopLocalAiRuntimeFetch = codevalancheLocalEngineRuntimeLoopbackFetch,
): Promise<CodevalancheDesktopLocalAiRuntimeState> {
  const controller = new AbortController()
  // Which of the two reasons a read can end without an answer is the whole
  // point (D1, 14.1): OUR clock running out says nothing about the engine,
  // while a refused connection or an error reply does.
  let timedOut = false
  const timeoutHandle = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, CODEVALANCHE_LOCAL_ENGINE_RUNTIME_STATUS_TIMEOUT_MS)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, engineReachable: false }
    const response = await fetchImpl(`${resolveCodevalancheManagedLocalEngineBaseUrl()}/api/runtime/status`, {
      method: "GET",
      headers: auth,
      signal: controller.signal,
    })
    if (!response.ok) return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, engineReachable: false }
    const payload = readRuntimePage(await response.json().catch(() => null))
    if (!payload) return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN, statusRead: "answered" }
    return normalizeCodevalancheDesktopLocalAiRuntimeState(payload, true)
  } catch {
    if (timedOut) return CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN
    return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, engineReachable: false }
  } finally {
    clearTimeout(timeoutHandle)
  }
}

export async function sendCodevalancheDesktopLocalAiRuntimeAction(
  input: {
    readonly action: "start" | "stop" | "recover" | "shutdown"
    readonly modelTag?: string
    /**
     * Start only: let a changed Default context reach a model that is already
     * loaded (engine-control's `start_replanning`). Sent by an agent run's
     * preparation and nothing else — see `/api/runtime/start` in main.rs.
     */
    readonly replan?: boolean
  },
  fetchImpl: CodevalancheDesktopLocalAiRuntimeFetch = codevalancheLocalEngineRuntimeLoopbackFetch,
): Promise<CodevalancheDesktopLocalAiRuntimeActionOutcome> {
  const controller = new AbortController()
  let timedOut = false
  const timeoutHandle = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, CODEVALANCHE_LOCAL_ENGINE_RUNTIME_TIMEOUT_MS)
  try {
    const auth = await resolveCodevalancheManagedLocalEngineAuthHeaders()
    if (!auth) throw new Error("Codevalanche Local AI Engine is not running.")
    const route = input.action === "shutdown" ? "/shutdown" : codevalancheRoutePath("/api/runtime/:param", input.action)
    const response = await fetchImpl(`${resolveCodevalancheManagedLocalEngineBaseUrl()}${route}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        ...(input.modelTag ? { model: input.modelTag } : {}),
        ...(input.action === "start" && input.replan === true ? { replan: true } : {}),
      }),
      signal: controller.signal,
    })
    const raw: unknown = await response.json().catch(() => null)
    if (input.action !== "shutdown") {
      const result = readRuntimeChange(input.action, response.status, raw)
      return {
        ...result, status: response.status,
        runtime: result.runtime
          ? normalizeCodevalancheDesktopLocalAiRuntimeState(result.runtime, true)
          : { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN, statusRead: "answered" },
      }
    }
    const receipt = readShutdownReceipt(response.status, raw)
    return {
      ...receipt, status: response.status,
      runtime: receipt.ok
        ? CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED
        : { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN, statusRead: "answered" },
    }
  } catch (error) {
    // OUR clock ran out on a Start: the engine was reached and is still
    // working. Not a failure and not an unreachable engine; the caller reads
    // the status door for the rest. Only a Start can be "pending".
    if (timedOut && input.action === "start") {
      return {
        ok: true,
        status: 202,
        code: CODEVALANCHE_LOCAL_ENGINE_START_PENDING_CODE,
        message: null,
        // The engine keeps `starting` for the whole load; that is what the
        // status door will say, so that is what the row shows meanwhile.
        runtime: { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN, status: "starting" },
      }
    }
    return {
      ok: false,
      status: 503,
      code: "codevalanche_local_engine_unreachable",
      message: error instanceof Error ? error.message : "The Codevalanche local engine is not reachable.",
      runtime: { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, engineReachable: false },
    }
  } finally {
    clearTimeout(timeoutHandle)
  }
}
