import { AsyncLocalStorage } from "node:async_hooks"

import {
  type SupportedAiProvider,
} from "../textModelProviderIds.ts"
import type { TextModelInvocationOptions } from "../textModels.ts"
import {
  buildProviderContinuationInvocationFingerprint,
  digestProviderContinuationResult,
  isPlainTextProviderContinuationInvocation,
  sanitizeProviderContinuationReason,
  type ProviderContinuationInvocationFingerprint,
  type ProviderContinuationOpaqueReference,
} from "./providerContinuationScopeValues.ts"

export type {
  ProviderContinuationInvocationFingerprint,
  ProviderContinuationOpaqueReference,
} from "./providerContinuationScopeValues.ts"

type ProviderContinuationCandidate = Readonly<{
  runtimeToken: object
  reference: ProviderContinuationOpaqueReference
  isProviderTerminalRecorded: () => boolean
  abort: (reason: string) => Promise<{ ok: boolean; reason?: string }>
}>

type ProviderContinuationBeginResult =
  | { ok: true; sessionable: true; candidate: ProviderContinuationCandidate }
  | { ok: true; sessionable: false; reason: string }
  | { ok: false; reason: string }

type ProviderContinuationDriver = Readonly<{
  providerId: SupportedAiProvider
  beginCandidate: (input: {
    turnKey: string
    purpose: "user-visible-turn"
    currentConversationWatermark: string | null
    invocationFingerprint: ProviderContinuationInvocationFingerprint
  }) => Promise<ProviderContinuationBeginResult>
  commitReference: (input: {
    turnKey: string
    reference: ProviderContinuationOpaqueReference
    watermark: string
  }) => Promise<{ ok: boolean; reason?: string }>
  abortReference: (input: {
    turnKey: string
    reference: ProviderContinuationOpaqueReference
    reason: string
  }) => Promise<{ ok: boolean; reason?: string }>
}>

type CandidateRecord = {
  owner: TurnState
  ordinal: number
  driver: ProviderContinuationDriver
  candidate: ProviderContinuationCandidate
  providerTextSha256: string | null
  state: "active" | "pending" | "prepared" | "committed" | "aborted" | "discarded"
}

type TurnState = {
  turnKey: string
  currentConversationWatermark: string | null
  naturalChatMetadata: unknown
  drivers: Map<SupportedAiProvider, ProviderContinuationDriver>
  candidates: CandidateRecord[]
  nextOrdinal: number
  bypassReasons: string[]
  continuationDisabled: boolean
}

type ActiveRuntimeCandidate = {
  providerId: SupportedAiProvider
  runtimeToken: object
  /**
   * Process-local, opaque metadata from the Natural Chat composition root.
   * Provider adapters may accept only genuine WeakMap-backed capabilities;
   * this generic seam never inspects or serializes the value.
   */
  invocationMetadata: unknown
}

type NaturalChatInvocationMarker = Readonly<{
  kind: "natural-chat-first-text"
  /** Reserved for typed composition-root metadata; the generic seam does not interpret it. */
  metadata: unknown
}>

type ProviderContinuationInvocationKind = "text" | "json-schema" | "tool-calling"
const activeTurnStorage = new AsyncLocalStorage<TurnState>()
const naturalChatInvocationStorage = new AsyncLocalStorage<NaturalChatInvocationMarker>()
const activeRuntimeCandidateStorage = new AsyncLocalStorage<ActiveRuntimeCandidate>()

/**
 * The provider wrapper calls this INSIDE each invokeWithRetry callback. A
 * failed native/schema attempt is therefore aborted before the retry policy
 * can start a fresh copy-on-write candidate.
 */
export async function runNativeTextModelAttemptWithProviderContinuation<T>(
  providerId: SupportedAiProvider,
  invocation: Pick<TextModelInvocationOptions,
    "modelId" | "connectionId" | "reasoningEffort" | "systemInstruction" | "responseFormat" | "jsonSchema">,
  invocationKind: ProviderContinuationInvocationKind,
  operation: () => Promise<T>,
): Promise<T> {
  const turn = activeTurnStorage.getStore()
  if (!turn || naturalChatInvocationStorage.getStore()?.kind !== "natural-chat-first-text") {
    return operation()
  }
  if (invocationKind !== "text" || !isPlainTextProviderContinuationInvocation(invocation)) {
    return operation()
  }
  const driver = turn.drivers.get(providerId)
  if (!driver) return operation()
  if (turn.continuationDisabled) return operation()

  // A second explicitly-marked invocation supersedes an earlier uncommitted
  // success in the same canonical turn. Release its provider lease first.
  const superseded = await abortCandidateRecords(turn, ["pending", "prepared"], "superseded_candidate")
  if (!superseded.ok) {
    recordBypass(turn, "superseded_candidate_abort_failed")
    return operation()
  }

  let begun: ProviderContinuationBeginResult
  try {
    begun = await driver.beginCandidate({
      turnKey: turn.turnKey,
      purpose: "user-visible-turn",
      currentConversationWatermark: turn.currentConversationWatermark,
      invocationFingerprint: buildProviderContinuationInvocationFingerprint(invocation),
    })
  } catch {
    recordBypass(turn, "begin_exception")
    turn.continuationDisabled = true
    return operation()
  }
  if (!begun.ok) {
    recordBypass(turn, `begin_${sanitizeProviderContinuationReason(begun.reason)}`)
    turn.continuationDisabled = true
    return operation()
  }
  if (!begun.sessionable) {
    recordBypass(turn, begun.reason)
    turn.continuationDisabled = true
    return operation()
  }

  const record: CandidateRecord = {
    owner: turn,
    ordinal: turn.nextOrdinal++,
    driver,
    candidate: begun.candidate,
    providerTextSha256: null,
    state: "active",
  }
  turn.candidates.push(record)
  // A retry is a distinct provider attempt. Only the first copy-on-write
  // candidate may consume the proof-bound prompt override; every later
  // attempt keeps the full prompt even though it shares the Natural Chat ALS.
  const invocationMetadata = record.ordinal === 1
    ? naturalChatInvocationStorage.getStore()?.metadata
    : null
  try {
    const result = await activeRuntimeCandidateStorage.run({
      providerId,
      runtimeToken: begun.candidate.runtimeToken,
      invocationMetadata,
    }, operation)
    record.providerTextSha256 = digestProviderContinuationResult(result)
    if (!begun.candidate.isProviderTerminalRecorded()) {
      const aborted = await abortCandidateRecord(record, "provider_terminal_missing")
      recordBypass(turn, aborted.ok ? "provider_terminal_missing" : "provider_terminal_abort_failed")
      return result
    }
    record.state = "pending"
    return result
  } catch (error) {
    if (record.state === "active") {
      await abortCandidateRecord(record, "provider_attempt_failed")
    }
    throw error
  }
}

async function abortCandidateRecords(
  state: TurnState,
  states: CandidateRecord["state"][],
  reason: string,
) {
  let ok = true
  for (const candidate of state.candidates) {
    if (!states.includes(candidate.state)) continue
    const result = await abortCandidateRecord(candidate, reason)
    if (!result.ok) ok = false
  }
  return ok ? { ok: true as const } : { ok: false as const }
}

async function abortCandidateRecord(record: CandidateRecord, reason: string) {
  let result: { ok: boolean; reason?: string }
  try {
    result = await record.candidate.abort(sanitizeProviderContinuationReason(reason))
  } catch {
    result = { ok: false, reason: "abort_exception" }
  }
  if (result.ok) {
    record.state = "aborted"
  } else {
    record.state = "discarded"
    record.owner.continuationDisabled = true
  }
  return result
}

function recordBypass(state: TurnState, reason: string) {
  const safe = sanitizeProviderContinuationReason(reason)
  if (!state.bypassReasons.includes(safe)) state.bypassReasons.push(safe)
}
