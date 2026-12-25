import type { SteerClientAckPort, SteerClientDraft, SteerClientIdentity, SteerClientJson,
  SteerClientRecord, SteerClientResult, SteerClientStorage } from "./codevalancheSteerClientOutboxContract.ts"

const phases = new Set(["prepared", "inflight", "unknown", "accepted", "refused", "withdrawn", "consumed"])
const identityFields = ["authorityKey", "tenantId", "userId", "workspaceId", "conversationId", "intentId", "runId", "harnessId", "driverId", "accountKey", "modelId"] as const

/** Stable local comparison only. bodyIdentity belongs to the server encoder. */
function canonical(value: unknown): string {
  const seen = new Set<object>()
  function encode(item: unknown): string {
    if (item === null || typeof item === "boolean" || typeof item === "string") return JSON.stringify(item)
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item)
    if (typeof item !== "object" || item === null || seen.has(item)) throw new Error("steer_client_invalid_json")
    seen.add(item)
    try {
      if (Array.isArray(item)) return `[${Array.from(item, encode).join(",")}]`
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error("steer_client_invalid_json")
      return `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${encode((item as Record<string, unknown>)[key])}`).join(",")}}`
    } finally { seen.delete(item) }
  }
  return encode(value)
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}
function capture(draft: SteerClientDraft): SteerClientDraft {
  const copy = JSON.parse(canonical(draft)) as SteerClientDraft
  if (!copy.identity || identityFields.some(field => typeof copy.identity[field] !== "string" || !copy.identity[field])
    || !(copy.identity.turnId === null || typeof copy.identity.turnId === "string" && copy.identity.turnId.length > 0)
    || typeof copy.draftRevision !== "string" || !copy.draftRevision || typeof copy.message !== "string"
    || typeof copy.bodyIdentity !== "string" || !copy.bodyIdentity || !Array.isArray(copy.materials)
    || !("attachmentSnapshot" in copy)) throw new Error("steer_client_invalid_draft")
  return freeze(copy)
}
function draftOf(record: SteerClientDraft): SteerClientDraft {
  return { identity: record.identity, draftRevision: record.draftRevision, message: record.message,
    bodyIdentity: record.bodyIdentity, materials: record.materials, attachmentSnapshot: record.attachmentSnapshot }
}
function namespaceOf(identity: SteerClientIdentity) { return JSON.stringify([identity.authorityKey, identity.tenantId, identity.userId, identity.workspaceId, identity.conversationId]) }
function keyOf(identity: SteerClientIdentity) { return JSON.stringify([namespaceOf(identity), identity.intentId]) }
function sameDraft(a: SteerClientDraft, b: SteerClientDraft) { return canonical(draftOf(a)) === canonical(draftOf(b)) }
function checked(record: SteerClientRecord, key: string): SteerClientRecord {
  const draft = capture(draftOf(record))
  if (record.version !== 1 || record.key !== key || key !== keyOf(draft.identity) || record.namespace !== namespaceOf(draft.identity)
    || !phases.has(record.phase) || typeof record.createdAt !== "string" || !Number.isFinite(Date.parse(record.createdAt))
    || !(record.attemptId === null || typeof record.attemptId === "string" && record.attemptId.length > 0)
    || !(record.reason === null || typeof record.reason === "string") || !("receipt" in record)
    || (record.phase === "prepared" && (record.attemptId !== null || record.receipt !== null || record.reason !== null))
    || (record.phase !== "prepared" && record.phase !== "withdrawn" && !record.attemptId)
    || (record.phase !== "accepted" && record.phase !== "consumed" && record.receipt !== null)
    || ((record.phase === "accepted" || record.phase === "consumed") && record.receipt === null)) throw new Error("steer_client_corrupt_record")
  return freeze(JSON.parse(canonical(record)) as SteerClientRecord)
}

/** The person deleted this message while nobody could say whether it arrived. */
export const STEER_CLIENT_LET_GO = "steer_client_let_go"

/** Nothing left to deliver, look up or show for this record (B3). */
export function isSteerClientRecordTerminal(record: Pick<SteerClientRecord, "phase">): boolean {
  return record.phase === "refused" || record.phase === "withdrawn" || record.phase === "consumed"
}

export function createSteerClientOutbox(options: {
  storage: SteerClientStorage; ack: SteerClientAckPort
  /** Synchronous current owner AND target fence. This is not server auth. */
  isCurrent(identity: SteerClientIdentity): boolean
  now?: () => string
}) {
  const { storage, ack } = options
  const liveAccepted = new WeakMap<object, { record: SteerClientRecord; receipt: SteerClientJson }>()
  const now = options.now ?? (() => new Date().toISOString())
  const isCurrent = (record: SteerClientRecord) => options.isCurrent(record.identity)
  async function read(key: string) {
    const record = await storage.read(key)
    return record === null ? null : checked(record, key)
  }
  function update(expected: SteerClientRecord, apply: (current: SteerClientRecord) => SteerClientRecord) {
    return storage.change(expected.key, raw => {
      if (!raw) throw new Error("steer_client_record_missing")
      const current = checked(raw, expected.key)
      if (!sameDraft(current, expected)) throw new Error("steer_client_intent_conflict")
      return checked(apply(current), expected.key)
    }).then(record => checked(record, expected.key))
  }
  function enqueue(source: SteerClientDraft) {
    // This copy deliberately precedes the first promise/await.
    const draft = capture(source), key = keyOf(draft.identity)
    const prepared: SteerClientRecord = checked({ ...draft, version: 1, key, namespace: namespaceOf(draft.identity),
      createdAt: now(), phase: "prepared", attemptId: null, receipt: null, reason: null }, key)
    return storage.change(key, raw => {
      if (!raw) return prepared
      const current = checked(raw, key)
      if (!sameDraft(current, draft)) throw new Error("steer_client_intent_conflict")
      return current
    }).then(record => checked(record, key))
  }
  async function unknown(record: SteerClientRecord, reason: string): Promise<SteerClientResult> {
    let saved = record
    try { saved = await update(record, current => current.phase === "inflight" || current.phase === "unknown"
      ? { ...current, phase: "unknown", reason } : current) } catch { /* Keep the committed claim; never resend. */ }
    return freeze({ kind: "unknown", record: saved, reason })
  }
  async function inspect(record: SteerClientRecord, raw: unknown): Promise<SteerClientResult> {
    const view = await ack.inspect(raw, record)
    if (view.kind === "unknown") return unknown(record, view.reason)
    if ((view.kind !== "accepted" && view.kind !== "refused") || canonical(view.identity) !== canonical(record.identity)
      || view.bodyIdentity !== record.bodyIdentity) return unknown(record, "steer_client_ack_binding_mismatch")
    if (view.kind === "refused") {
      if (record.phase === "accepted" || record.phase === "consumed") return unknown(record, "steer_client_contradictory_receipt")
      let settledElsewhere = false
      const saved = await update(record, current => {
        settledElsewhere = current.phase === "refused"
        return current.phase === "accepted" || current.phase === "consumed" || current.reason === STEER_CLIENT_LET_GO ? current
          : { ...current, phase: "refused", reason: view.reason }
      })
      // Deleted while this answer was on its way: a refusal does not free it for the queue.
      if (saved.phase === "withdrawn") return freeze({ kind: "withdrawn", record: saved, reason: STEER_CLIENT_LET_GO })
      if (saved.phase !== "refused") return unknown(saved, "steer_client_contradictory_receipt")
      return freeze({ kind: "refused", record: saved, reason: view.reason, ...(settledElsewhere ? { settledElsewhere: true as const } : {}) })
    }
    if (view.receipt === null) return unknown(record, "steer_client_empty_receipt")
    const receipt = freeze(JSON.parse(canonical(view.receipt)) as SteerClientJson)
    let saved: SteerClientRecord = freeze({ ...record, phase: record.phase === "consumed" ? "consumed" : "accepted", receipt, reason: null })
    let localReceipt: "saved" | "pending" = "pending"
    try {
      saved = await update(record, current => ({ ...current, phase: current.phase === "consumed" ? "consumed" : "accepted", receipt, reason: null }))
      localReceipt = "saved"
    } catch { /* Server acceptance is known even when its local copy cannot commit. */ }
    const result: SteerClientResult = freeze({ kind: "accepted", record: saved, receipt, localReceipt, publicationAllowed: isCurrent(saved) })
    liveAccepted.set(result, { record: saved, receipt })
    return result
  }
  async function reconcileRecord(record: SteerClientRecord): Promise<SteerClientResult> {
    if (record.phase === "refused") return freeze({ kind: "refused", record, reason: record.reason ?? record.phase, settledElsewhere: true })
    if (record.phase === "withdrawn") return freeze({ kind: "withdrawn", record, reason: record.reason ?? record.phase })
    if (!isCurrent(record)) return freeze({ kind: "withdrawn", record, reason: "steer_client_authority_withdrawn" })
    if (record.phase === "prepared") return unknown(record, "steer_client_not_dispatched")
    try { return await inspect(record, await ack.lookup(record)) }
    catch { return unknown(record, "steer_client_lookup_unknown") }
  }
  async function requireRecord(key: string) {
    const record = await read(key)
    if (!record) throw new Error("steer_client_record_missing")
    return record
  }
  async function deliver(key: string): Promise<SteerClientResult> {
    const record = await requireRecord(key)
    if (record.phase !== "prepared") return reconcileRecord(record)
    if (!isCurrent(record)) {
      const saved = await update(record, current => current.phase === "prepared"
        ? { ...current, phase: "withdrawn", reason: "steer_client_authority_withdrawn" } : current)
      return freeze({ kind: "withdrawn", record: saved, reason: "steer_client_authority_withdrawn" })
    }
    const attemptId = globalThis.crypto.randomUUID()
    const claim = await update(record, current => current.phase === "prepared" ? { ...current, phase: "inflight", attemptId } : current)
    if (claim.phase !== "inflight" || claim.attemptId !== attemptId) return reconcileRecord(claim)
    const withdraw = async (): Promise<SteerClientResult> => {
      const saved = await update(claim, current => ({ ...current, phase: "withdrawn", reason: "steer_client_authority_withdrawn" }))
      return freeze({ kind: "withdrawn", record: saved, reason: "steer_client_authority_withdrawn" })
    }
    // An account switch can happen during the commit. No await between this
    // fence and invoking send, which independently authenticates on the server.
    if (!isCurrent(claim)) return withdraw()
    try { return await inspect(claim, await ack.send(claim)) }
    catch (error) {
      // The port's own fence, passed while it hashed the message: nothing was requested.
      if (error instanceof Error && error.message === "steer_client_authority_withdrawn") return withdraw()
      return unknown(claim, "steer_client_delivery_unknown")
    }
  }
  function canAdopt(result: SteerClientResult, ticket: SteerClientDraft) {
    const issued = liveAccepted.get(result)
    if (!issued || result.kind !== "accepted" || !isCurrent(issued.record)) return false
    try { return sameDraft(issued.record, capture(ticket)) } catch { return false }
  }
  async function consume(result: SteerClientResult, ticket: SteerClientDraft) {
    // Capture before await; this API marks the old intent only, never edits UI.
    const captured = capture(ticket)
    if (!canAdopt(result, captured)) return false
    const issued = liveAccepted.get(result)!
    await update(issued.record, current => ({ ...current, phase: "consumed", receipt: issued.receipt, reason: null }))
    return canAdopt(result, captured)
  }
  async function page(namespace: string, after: string | null = null, limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("steer_client_invalid_page_limit")
    const result = await storage.page(namespace, after, limit)
    if (result.records.length > limit) throw new Error("steer_client_corrupt_page")
    return { ...result, records: result.records.map(record => {
      const item = checked(record, record.key)
      if (item.namespace !== namespace) throw new Error("steer_client_foreign_page")
      return item
    }) }
  }
  /**
   * B3: forget a record nothing can change any more -- refused, withdrawn
   * (never sent) or consumed (accepted and already shown). Re-read inside the
   * call so a record that moved on since the page was read is kept. Every
   * other phase may still owe a reconciliation and is never removed.
   */
  async function prune(key: string): Promise<boolean> {
    if (!storage.remove) return false
    const record = await read(key)
    if (!record || !isSteerClientRecordTerminal(record)) return false
    await storage.remove(key)
    return true
  }
  /**
   * The person deleted a message nobody could confirm. The record stays, closed, instead of being removed:
   * without it the same words sent again from another window would leave a second time.
   */
  async function letGo(key: string): Promise<void> {
    const record = await read(key)
    if (record) await update(record, current => current.phase === "prepared" || current.phase === "inflight" || current.phase === "unknown"
      ? { ...current, phase: "withdrawn", reason: STEER_CLIENT_LET_GO } : current)
  }
  return { enqueue, deliver, letGo, reconcile: async (key: string) => reconcileRecord(await requireRecord(key)), read, page, canAdopt, consume, prune }
}
