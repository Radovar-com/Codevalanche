import { readControlReceipt } from "./codevalancheControlReceipt.ts"
import { invalidRunId } from "./codevalancheRunRecoveryRead.ts"
import { readSteerReply, validSteerInput } from "./codevalancheRunSteer.ts"
import { agentMessageRoutes, type AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from "./codevalancheAgentPersistedJson.ts"
import type { SteerClientAckPort, SteerClientAckView, SteerClientIdentity, SteerClientJson, SteerClientRecord } from "./codevalancheSteerClientOutboxContract.ts"
import type { SteerReceipt } from "./codevalancheSteerDeliveryContracts.ts"

const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const keys = (value: Record<string, unknown>, expected: string[]) => Object.keys(value).sort().join(",") === expected.sort().join(",")
const iso = (value: unknown) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(value) && Number.isFinite(Date.parse(value))
async function hash(value: unknown) {
  const bytes = new TextEncoder().encode(canonical(value))
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}
/** Exactly Sol1 steerBodyHash({message,materials}), with its existing pure
 * canonical encoder and browser WebCrypto. No alternate wire digest/schema.
 * The files riding a message (attachment-store references) are part of it. */
export function computeSteerClientBodyIdentity(message: string, materials: readonly SteerClientJson[] = []) {
  if (typeof message !== "string") return Promise.reject(new Error("steer_body_invalid"))
  return hash({ message, materials })
}

type SteerTransportInput<A extends "deliver" | "reconcile"> = {
  runId: string; messageId: string; message: string; materials: readonly SteerClientJson[]; action: A; mode?: "now"
}

/** The caller supplies the existing authenticated endpoint. Reconciliation
 * uses Sol1's explicit action, which cannot invoke native delivery. */
export function createSteerClientReceiptPort(options: {
  isCurrent(identity: SteerClientIdentity): boolean
  transport: {
    send(input: SteerTransportInput<"deliver">): Promise<unknown>
    lookup(input: SteerTransportInput<"reconcile">): Promise<unknown>
  }
  /** "now" for a message sent as stop-and-redirect: how it is delivered, never part of its identity. */
  modeOf?(record: SteerClientRecord): "now" | undefined
}): SteerClientAckPort {
  const localRefusals = new WeakMap<object, SteerClientAckView>()
  const unknown = (reason: string): SteerClientAckView => ({ kind: "unknown", reason })
  function refuse(expected: SteerClientRecord, reason: string) {
    const marker = Object.freeze({})
    localRefusals.set(marker, { kind: "refused", identity: structuredClone(expected.identity), bodyIdentity: expected.bodyIdentity, reason })
    return marker
  }
  async function inspect(raw: unknown, expected: SteerClientRecord): Promise<SteerClientAckView> {
    const local = object(raw) ? localRefusals.get(raw as object) : undefined
    if (local && local.kind === "refused" && canonical(local.identity) === canonical(expected.identity) && local.bodyIdentity === expected.bodyIdentity) return local
    try {
      // The v1 server returns a JSON envelope with receipt. A success boolean
      // alone carries no acceptance; HMAC verification stays on the server.
      const receipt = object(object(raw)?.receipt), scope = object(receipt?.scope)
      if (!receipt || !scope || !keys(receipt, ["format", "scope", "key", "bodySha256", "message", "materials", "attemptId", "phase", "createdAt", "native", "refusal", "projection"])
        || receipt.format !== "codevalanche.steer_receipt.v1" || !keys(scope, ["tenantId", "userId", "workspaceId", "conversationId", "runId", "intentId"])) return unknown("steer_receipt_invalid")
      const id = expected.identity
      const bound = { tenantId: id.tenantId, userId: id.userId, workspaceId: id.workspaceId, conversationId: id.conversationId, runId: id.runId, intentId: id.intentId }
      if (canonical(scope) !== canonical(bound) || receipt.message !== expected.message || !Array.isArray(receipt.materials)
        || canonical(receipt.materials) !== canonical(expected.materials) || expected.attachmentSnapshot !== null
        || receipt.bodySha256 !== expected.bodyIdentity || receipt.bodySha256 !== await computeSteerClientBodyIdentity(expected.message, expected.materials)
        || receipt.key !== await hash(bound)) return unknown("steer_receipt_binding_mismatch")
      if (typeof receipt.attemptId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(receipt.attemptId)
        || !iso(receipt.createdAt) || (receipt.projection !== "pending" && receipt.projection !== "complete")) return unknown("steer_receipt_invalid")
      if (receipt.phase === "dispatching" && receipt.native === null && receipt.refusal === null && receipt.projection === "pending") return unknown("steer_delivery_indeterminate")
      if (receipt.phase === "refused" && receipt.native === null && typeof receipt.refusal === "string" && receipt.refusal.length > 0
        && receipt.projection === "pending") return { kind: "refused", identity: id, bodyIdentity: expected.bodyIdentity, reason: receipt.refusal }
      const native = object(receipt.native)
      if (receipt.phase !== "accepted" || receipt.refusal !== null || !native || !keys(native, ["harnessId", "acceptedAt"])
        || native.harnessId !== id.harnessId || !iso(native.acceptedAt)) return unknown("steer_receipt_invalid")
      // Type-only import keeps Sol1's Node crypto out of the browser bundle.
      const accepted = receipt as unknown as SteerReceipt
      return { kind: "accepted", identity: id, bodyIdentity: accepted.bodySha256,
        receipt: JSON.parse(JSON.stringify(accepted)) as SteerClientJson }
    } catch { return unknown("steer_receipt_invalid") }
  }
  return {
    async send(record) {
      // Files ride as attachment-store references (`materials`), never bytes;
      // a client-made snapshot of them is never sent and never flattened.
      if (record.attachmentSnapshot !== null) return refuse(record, "steer_materials_invalid")
      if (record.bodyIdentity !== await computeSteerClientBodyIdentity(record.message, record.materials)) return refuse(record, "steer_body_identity_conflict")
      // Hashing is asynchronous: fence the exact selection again before effect.
      if (!options.isCurrent(record.identity)) throw new Error("steer_client_authority_withdrawn")
      const mode = options.modeOf?.(record)
      return options.transport.send({ runId: record.identity.runId, messageId: record.identity.intentId, message: record.message,
        materials: record.materials, action: "deliver", ...(mode ? { mode } : {}) })
    },
    async lookup(record) {
      if (!options.isCurrent(record.identity)) throw new Error("steer_client_authority_withdrawn")
      return options.transport.lookup({ runId: record.identity.runId, messageId: record.identity.intentId, message: record.message, materials: record.materials, action: "reconcile" })
    },
    inspect,
  }
}

/** Same existing authenticated route for deliver and reconcile. The server
 * owns the action semantics and derives tenant/user/run authorization. */
export function createSteerClientHttpReceiptPort(options: {
  isCurrent(identity: SteerClientIdentity): boolean
  fetchImpl?: typeof fetch
  signal?: () => AbortSignal | undefined
  modeOf?(record: SteerClientRecord): "now" | undefined
}): SteerClientAckPort {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const request = async (input: SteerTransportInput<"deliver"> | SteerTransportInput<"reconcile">) => {
    const { runId, ...body } = input
    if (invalidRunId(runId) || !Array.isArray(body.materials)) return null
    const payload = { ...body, materials: [...body.materials] } satisfies AgentMessageRequests["runs.steer"]
    if (!validSteerInput(payload)) return null
    const signal = options.signal?.()
    const response = await fetchImpl(agentMessageRoutes["runs.steer"].path(runId), {
      method: agentMessageRoutes["runs.steer"].method, credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal,
    })
    const value = await readControlReceipt(response)
    if (signal?.aborted) throw signal.reason
    if (response.status !== 200 && response.status !== 409 && response.status !== 400) return null
    return readSteerReply(value, response.ok && response.status === 200, runId, payload.messageId)
  }
  return createSteerClientReceiptPort({ isCurrent: options.isCurrent, transport: { send: request, lookup: request }, modeOf: options.modeOf })
}
