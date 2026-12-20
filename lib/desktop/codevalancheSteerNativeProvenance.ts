import { AsyncLocalStorage } from "node:async_hooks"
import { steerBodyHash, type SteerScope } from "../agent/codevalancheSteerDeliveryContracts.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope } from "../agent/codevalancheAgentHarnessTelemetry.ts"
import { hashCodevalancheConversationHandoffSessionId } from "./chat/codevalancheConversationHandoff.ts"

/** `textSha256` lets an adapter that sees only the words find the delivery; it is never journaled. */
type Provenance = Readonly<{ scope: SteerScope; intentKey: string; bodySha256: string; textSha256: string }>
const storageKey = Symbol.for("codevalanche.steer.nativeProvenance.v1")
const cells = globalThis as typeof globalThis & { [storageKey]?: AsyncLocalStorage<Provenance> }
const storage = cells[storageKey] ??= new AsyncLocalStorage<Provenance>()

/** The existing Sol1 full-scope key, never a new receipt/id scheme. */
export function readCodevalancheSteerNativeIntentKey(input: { runId: string; messageId: string; message: string }): string | null {
  const provenance = storage.getStore()
  return provenance?.scope.runId === input.runId && provenance.scope.intentId === input.messageId
    && provenance.textSha256 === steerBodyHash(input.message) ? provenance.intentKey : null
}

/** Existing delivered envelope extended with server-bound native provenance.
 * Run-owner evidence ACK after actual acceptance; never appendStreamed. */
export function buildCodevalancheSteerNativeAcceptanceEvidence(input: {
  source: "codex_cli" | "claude_cli"; runId: string; messageId: string; message: string
  nativeSessionId: string; turnId: string | null; deliveredAt?: string
}): string | null {
  const provenance = storage.getStore()
  if (!provenance || !readCodevalancheSteerNativeIntentKey(input) || !input.nativeSessionId.trim()) return null
  const envelope = JSON.parse(buildCodevalancheHarnessSteerDeliveredEnvelope({ source: input.source, runId: input.runId,
    messageId: input.messageId, turnId: input.source === "codex_cli" ? input.turnId : null, deliveredAt: input.deliveredAt })) as Record<string, unknown>
  const { textSha256: _textSha256, ...bound } = provenance
  return JSON.stringify({ ...envelope, provenance: { ...bound,
    nativeSessionKey: hashCodevalancheConversationHandoffSessionId(input.nativeSessionId) } })
}
