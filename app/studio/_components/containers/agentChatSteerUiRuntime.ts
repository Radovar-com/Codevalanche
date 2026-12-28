import { encodeSteerBodyIdentity, type SteerReceipt } from "@/lib/agent/codevalancheSteerWire"
import { IndexedDbSteerClientStorage } from "@/lib/agent/codevalancheSteerClientIndexedDb"
import { createSteerClientOutbox, isSteerClientRecordTerminal, STEER_CLIENT_LET_GO } from "@/lib/agent/codevalancheSteerClientOutbox"
import { steerPolicy } from "../../../../lib/agent/codevalancheRunSteer.ts"
import { createSteerClientHttpReceiptPort } from "@/lib/agent/codevalancheSteerClientReceipt"
import { studioRequestSignal } from "@/lib/client-runtime/studioRequest"
import type { SteerClientDraft, SteerClientIdentity, SteerClientRecord, SteerClientStorage } from "@/lib/agent/codevalancheSteerClientOutboxContract"
import type { CodevalancheComposerSteerAttempt, CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"
import type { StudioChatLocalEntry } from "@/app/studio/_state/studioReducer"
import { createAgentChatSteerOutboxActions } from "./agentChatSteerOutboxActions"
import { readAgentChatSteerFilesInFlight } from "./agentChatSteerFiles"
import { splitCodevalancheFigmaContextPrompt } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"

type ContentTicket = { revision: string; isContentCurrent: () => boolean }
export type AgentChatSteerUiState = {
  identity: Omit<SteerClientIdentity, "intentId" | "runId"> & { runId: string | null }
  conversationKey: string
  canUseRun: (runId: string) => boolean
  captureContent: () => ContentTicket
  readComposer: () => { agentPrompt: string; pendingChatAttachments?: readonly { readonly localId?: string }[]; composerReferences?: readonly unknown[]; localEntries?: readonly Pick<StudioChatLocalEntry, "id">[] }
  project: (entry: StudioChatLocalEntry) => void
  recordAcceptedSteer?: (delivery: { runId: string; messageId: string; turnId: null; deliveredAt: string }) => void
  changePrompt: (message: string, recoveredContentIntent?: string) => void
  /**
   * A recovered steer that may already be with the agent: its own row says
   * it is not confirmed and offers Send again under the SAME identity.
   */
  keepUnconfirmed?: (attempt: CodevalancheComposerSteerAttempt) => void
  rememberPending: (attempt: CodevalancheComposerSteerAttempt) => void
  forgetPending: (attempt: CodevalancheComposerSteerAttempt) => void
  onUnknown: () => void
}
const namespace = (id: AgentChatSteerUiState["identity"]) => JSON.stringify([id.authorityKey, id.tenantId, id.userId, id.workspaceId, id.conversationId])
const ticketKey = (id: SteerClientIdentity) => JSON.stringify([id.authorityKey, id.tenantId, id.userId, id.workspaceId, id.conversationId, id.intentId])
const hasMaterial = (chat: ReturnType<AgentChatSteerUiState["readComposer"]>) => Boolean(chat.pendingChatAttachments?.length || chat.composerReferences?.length)
/** The person's words of a sent steer: the Figma block the agent got after them never goes back into the box. */
const personWords = (message: string) => splitCodevalancheFigmaContextPrompt(message).message
const boxHolds = (prompt: string, message: string) => prompt === message || prompt === personWords(message)
/**
 * B1: how long one steer request (deliver or lookup) may take. A request that
 * hangs is aborted and answered like any lost answer -- `indeterminate`, so the
 * words are never sent twice -- instead of holding every later message behind it.
 */
const AGENT_CHAT_STEER_REQUEST_TIMEOUT_MS = steerPolicy.deadlines.clientAttempt.value

/** Unconfirmed messages the person deleted here, kept for the case where the saved record could not be closed yet. */
const letGoHere = new Set<string>()

/** Normal renderer runtime. Tests may replace IO only; production uses strict
 * IndexedDB and the published same-origin Sol1/L4 HTTP receipt port. */
export function createAgentChatSteerUiRuntime(input: {
  current: () => AgentChatSteerUiState
  isScopeCurrent?: () => boolean
  storage?: SteerClientStorage
  fetchImpl?: typeof fetch
  /** Tests shorten it; production uses AGENT_CHAT_STEER_REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number
}) {
  let active = true
  const requestTimeoutMs = input.requestTimeoutMs ?? AGENT_CHAT_STEER_REQUEST_TIMEOUT_MS
  const storage = input.storage ?? new IndexedDbSteerClientStorage()
  const cached = new Map<string, SteerClientDraft>()
  const tickets = new Map<string, ContentTicket>()
  const uncertain = new Set<string>()
  const notified = new Set<string>()
  const isCurrent = (id: SteerClientIdentity) => {
    if (!isAskable(id, id.runId)) return false
    const now = input.current().identity
    return (!now.runId || id.runId === now.runId) && id.modelId === now.modelId
  }
  /**
   * A message of an EARLIER turn of this conversation, same account: the engine
   * may be asked what became of it and its row shown, nothing more. Sending,
   * adopting and the box stay behind `isCurrent`.
   */
  function isAskable(id: SteerClientIdentity, runId?: string): boolean {
    if (!active || input.isScopeCurrent?.() === false) return false
    const state = input.current(), now = state.identity
    return state.canUseRun(runId ?? now.runId ?? "") && id.authorityKey === now.authorityKey && id.tenantId === now.tenantId && id.userId === now.userId
      && id.workspaceId === now.workspaceId && id.conversationId === now.conversationId && id.harnessId === now.harnessId
      && id.driverId === now.driverId && id.accountKey === now.accountKey
  }
  // Stop-and-redirect is how a message is delivered, not what it is: kept
  // beside the durable record, by its identity, for its send only.
  const modes = new Map<string, "now">()
  const receiptPort = (isCurrent: (id: SteerClientIdentity) => boolean) => createSteerClientHttpReceiptPort({ isCurrent, fetchImpl: input.fetchImpl, signal: () => studioRequestSignal(requestTimeoutMs),
    modeOf: (record) => modes.get(ticketKey(record.identity)) })
  // Recovery queues nothing, so it does not settle a refusal either: the saved
  // record stays open and keeps the words, and the row offers Send again.
  // RETIRED HERE: saving a refusal found by recovery and forgetting the
  // message, which left its words nowhere after a project switch or a restart.
  const recovering = new Set<string>()
  const outboxFor = (current: (id: SteerClientIdentity) => boolean) => {
    const ack = receiptPort(current)
    return createSteerClientOutbox({ storage, isCurrent: current, ack: { ...ack, async inspect(raw, expected) {
      const view = await ack.inspect(raw, expected)
      return view.kind === "refused" && recovering.has(expected.key) ? { kind: "unknown", reason: view.reason } : view
    } } })
  }
  const outbox = outboxFor(isCurrent)
  /** The lookup alone: this one can neither send nor adopt. */
  const { reconcile: ask } = outboxFor(id => isAskable(id))
  /** Records this window has seen saved: one missing since was settled and removed by another window. */
  const saved = new Set<string>()
  let leave = () => {}
  const left = new Promise<void>(resolve => { leave = resolve })
  /**
   * One message is sent, or asked about again, by one of this app's windows at
   * a time. Whoever saves its refusal queues the words; any other finds it
   * saved and adds nothing. A first send never waits here: no other window
   * knows the message before its record is written. A runtime that is gone can
   * save nothing, so it does not hold the next one up.
   */
  function alone<T>(identity: SteerClientIdentity, task: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks
    if (!locks) return task()
    return new Promise(resolve => {
      let started = false
      locks.request(`codevalanche-steer:${ticketKey(identity)}`, () => {
        started = true
        const work = task()
        resolve(work)
        return Promise.race([work, left]).then(() => undefined, () => undefined)
      }).catch(() => { if (!started) resolve(task()) })
    })
  }
  /** Another window settled it, except when the person deleted it there: then nothing waits for them in the queue. */
  const takenOver = (record: SteerClientRecord): CodevalancheComposerSteerDelivery =>
    isAskable(record.identity) && record.reason !== STEER_CLIENT_LET_GO ? "taken_over" : "indeterminate"
  /** Send again and the automatic re-check. */
  async function resendOnce(draft: SteerClientDraft): Promise<CodevalancheComposerSteerDelivery> {
    const older = !isCurrent(draft.identity), key = JSON.stringify([namespace(draft.identity), draft.identity.intentId])
    const record = await outbox.read(key)
    if (record?.phase === "refused" || record?.phase === "withdrawn") return takenOver(record)
    if (!record && (older || saved.has(key))) {
      // Settled and removed elsewhere: never made anew, only looked up, and a refusal is not this window's to queue.
      const port = receiptPort(id => isAskable(id)), gone = draft as SteerClientRecord
      const { kind } = await port.inspect(await port.lookup(gone), gone)
      if (kind === "accepted") return "delivered"
      return kind === "refused" && isAskable(draft.identity) ? "taken_over" : "indeterminate"
    }
    return older && record && record.phase !== "prepared" ? await actions.adopt(await ask(key), draft) : await actions.submit(draft)
  }
  /**
   * B1/B3: ONE line per run. Steers to a run go out in the order they were
   * sent, each after the one before it has its answer, and every one of them
   * waits for the recovery that is reconciling this conversation's older
   * intents -- so a new message is held behind recovery, never refused by it.
   */
  let recovery: Promise<void> = Promise.resolve()
  const lines = new Map<string, Promise<void>>()
  /** What this window is sending or asking about, by message: the next one for the same message waits for it. */
  const sending = new Map<string, Promise<void>>()
  function inLine<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const earlier = lines.get(runId) ?? Promise.resolve()
    const run = Promise.all([earlier, recovery]).then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    lines.set(runId, tail)
    void tail.then(() => { if (lines.get(runId) === tail) lines.delete(runId) })
    return run
  }
  const actions = createAgentChatSteerOutboxActions({ outbox: { ...outbox, async enqueue(draft) {
    const record = await outbox.enqueue(draft)
    saved.add(record.key)
    return record
  } }, projectAccepted(draft, result) {
    if (!isCurrent(draft.identity)) return
    const current = input.current(), id = `desktop-run-steer:${draft.identity.runId}:${draft.identity.intentId}`
    const receipt = result.receipt as unknown as SteerReceipt
    current.recordAcceptedSteer?.({
      runId: receipt.scope.runId, messageId: receipt.scope.intentId, turnId: null, deliveredAt: receipt.native!.acceptedAt,
    })
    if (!current.readComposer().localEntries?.some(entry => entry.id === id)) current.project({
      id, role: "user", title: "You", body: draft.message,
      createdAt: receipt.native!.acceptedAt, modelId: draft.identity.modelId,
    })
    const ticket = tickets.get(ticketKey(draft.identity))
    // The current composer can contain a newer message with identical words.
    // Its material/revision is not consumed by this old accepted intent.
    const chat = current.readComposer()
    if (ticket?.isContentCurrent() && !hasMaterial(chat) && boxHolds(chat.agentPrompt, draft.message)) current.changePrompt("")
    current.forgetPending({ runId: draft.identity.runId, messageId: draft.identity.intentId, message: draft.message })
  } })
  function notify(record: SteerClientRecord) {
    if (!isCurrent(record.identity) || notified.has(record.key)) return
    notified.add(record.key); input.current().onUnknown()
  }
  /** Recoveries of one runtime run one after another; a new one starts after the last. */
  function recover(): Promise<void> {
    const run = recovery.then(recoverOnce, recoverOnce)
    recovery = run.then(() => undefined, () => undefined)
    return run
  }
  /** An earlier turn's message the agent has: its row stops asking. The transcript holds the words. */
  function settleOlder({ identity, receipt }: SteerClientRecord) {
    const deliveredAt = (receipt as unknown as SteerReceipt | null)?.native?.acceptedAt
    if (deliveredAt) input.current().recordAcceptedSteer?.({ runId: identity.runId, messageId: identity.intentId, turnId: null, deliveredAt })
  }
  async function recoverOnce(): Promise<void> {
    if (!active || input.isScopeCurrent?.() === false) return
    const initial = input.current(), owner = namespace(initial.identity), ticket = initial.captureContent()
    const records: SteerClientRecord[] = []
    let after: string | null = null
    const cursors = new Set<string>()
    do {
      const page = await outbox.page(owner, after, 50)
      records.push(...page.records)
      after = page.next
      if (after && cursors.has(after)) throw Error("steer_client_repeated_cursor")
      if (after) cursors.add(after)
    } while (after)
    // Newer unresolved intent is the candidate for an empty composer; every
    // other intent stays in the durable outbox and is still reconciled.
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    for (const record of records) {
      if (!active || input.isScopeCurrent?.() === false || namespace(input.current().identity) !== owner) return
      // B3: a refused, withdrawn or consumed intent owes nothing -- no lookup,
      // no wait. One for any run but the current one is forgotten for good, so
      // the outbox no longer grows with every steer ever sent.
      // RETIRED HERE: reconciling every past steer, consumed ones included,
      // one network lookup after another, on every run change, with Send held.
      if (isSteerClientRecordTerminal(record)) {
        if (record.identity.runId !== input.current().identity.runId) await outbox.prune(record.key).catch(() => false)
        continue
      }
      if (letGoHere.has(ticketKey(record.identity))) { await Promise.allSettled([outbox.letGo(record.key)]); continue }
      const older = !isCurrent(record.identity)
      // Of an earlier turn, only what was sent and has no answer yet is asked about.
      if (older && (!isAskable(record.identity) || record.phase === "prepared")) continue
      if (older && record.phase === "accepted") { settleOlder(record); continue }
      // The steer this tab is sending right now answers for itself.
      if (sending.has(ticketKey(record.identity))) continue
      cached.set(ticketKey(record.identity), record); saved.add(record.key)
      const before = input.current().readComposer()
      if (!older && ticket.revision === record.draftRevision && ticket.isContentCurrent() && !hasMaterial(before) && boxHolds(before.agentPrompt, record.message)) tickets.set(ticketKey(record.identity), ticket)
      recovering.add(record.key)
      const result = await (older ? ask : outbox.reconcile)(record.key).finally(() => recovering.delete(record.key))
      if (!(older ? isAskable(record.identity) : isCurrent(record.identity))) continue
      if (result.kind === "accepted") {
        if (older) settleOlder(result.record)
        else await actions.adopt(result, record)
        continue
      }
      const attempt = { runId: record.identity.runId, messageId: record.identity.intentId, message: record.message }
      // Another window can settle the intent while this lookup is in flight.
      if (result.record.phase === "accepted" || isSteerClientRecordTerminal(result.record)) {
        uncertain.delete(ticketKey(record.identity))
        input.current().forgetPending(attempt)
        continue
      }
      if (letGoHere.has(ticketKey(record.identity))) continue
      if (result.kind === "unknown") {
        uncertain.add(ticketKey(record.identity))
        const current = input.current(), chat = current.readComposer()
        // The words leave the box when a steer is sent (B2), so the box this
        // record was taken from is the EMPTIED one, and its content epoch
        // still matches when nobody typed since. Only a record that never
        // left this tab (`prepared`) is a definite non-delivery whose words
        // may go back into that empty box. One that was sent may already be
        // with the agent -- the owner's Windows 1.1.80 case: delivered, then
        // back in the box after a pane switch with Send active -- so it stays
        // on its own row, and one this tab already holds a receipt for was
        // delivered and says nothing more.
        // RETIRED HERE: every unresolved record refilled an empty box on each
        // return to the conversation.
        const ownsContent = !older && ticket.revision === record.draftRevision && ticket.isContentCurrent()
        if (result.record.phase === "prepared") {
          if (ownsContent && !hasMaterial(chat) && !chat.agentPrompt) {
            current.changePrompt(personWords(record.message), record.draftRevision)
            tickets.set(ticketKey(record.identity), current.captureContent())
          }
        } else {
          const id = `desktop-run-steer:${record.identity.runId}:${record.identity.intentId}`
          if (!chat.localEntries?.some(entry => entry.id === id)) current.project({
            id, role: "user", title: "You", body: record.message, createdAt: record.createdAt, modelId: record.identity.modelId,
          })
          current.keepUnconfirmed?.(attempt)
        }
        if (ownsContent && boxHolds(current.readComposer().agentPrompt, record.message)) current.rememberPending({ ...attempt, contentIntent: record.draftRevision })
        notify(record)
      }
    }
  }
  async function submit(source: CodevalancheComposerSteerAttempt, options: { resend?: boolean } = {}): Promise<CodevalancheComposerSteerDelivery> {
    // All mutable caller state is captured before hashing or IndexedDB awaits.
    const attempt = { runId: source.runId, messageId: source.messageId, message: source.message,
      materials: (source.materials ?? []).map((material) => ({ type: material.type, batchId: material.batchId, id: material.id })) }
    const current = input.current(), selected = { ...current.identity }
    if (!options.resend && selected.runId && selected.runId !== attempt.runId) return "indeterminate"
    const identity: SteerClientIdentity = { ...selected, runId: attempt.runId, intentId: attempt.messageId }
    let key = ticketKey(identity), draft: SteerClientDraft | Omit<SteerClientDraft, "bodyIdentity"> | undefined = cached.get(key)
    if (!draft) {
      const revision = current.captureContent().revision
      const prior = [...cached.entries()].find(([candidate, value]) => value.draftRevision === revision && uncertain.has(candidate)
        && isCurrent(value.identity) && value.identity.runId === attempt.runId && value.message === attempt.message
        && JSON.stringify(value.materials) === JSON.stringify(attempt.materials))
      if (prior) { key = prior[0]; draft = prior[1] }
    }
    if (options.resend && !draft) {
      // This runtime never saw the message (the conversation was closed meanwhile). Only its saved record can speak for it.
      try {
        const record = await outbox.read(JSON.stringify([namespace(identity), identity.intentId]))
        return record?.phase === "refused" || record?.phase === "withdrawn" ? takenOver(record) : "indeterminate"
      } catch { return "indeterminate" }
    }
    if (options.resend && draft && draft.identity.runId !== selected.runId && !isAskable(draft.identity)) return "indeterminate"
    const first = !draft
    try {
      if (!draft) {
        // References never ride a steer; files do only as this message's own
        // materials. Anything else in the box is not this message's to drop.
        // Files riding an earlier steer still waiting for its answer stay in the
        // box, but they are that message's, not this one's: the same rule the
        // submit path used to build this message (`readAgentChatSteerFilesInFlight`).
        // Nothing has been sent or kept yet, so a refusal here is a definite
        // "not delivered": the message goes to the queue.
        // RETIRED HERE: counting those held files as this message's, and
        // answering "indeterminate" -- a word-only message sent while an
        // earlier steer's files were held stood on "Checking…" with no draft
        // kept, so every re-check and "Send again" answered the same and the
        // words never reached the agent or the queue.
        const chat = current.readComposer(), steering = readAgentChatSteerFilesInFlight(current.conversationKey)
        const boxFiles = (chat.pendingChatAttachments ?? []).filter((file) => !file.localId || !steering.has(file.localId))
        if (chat.composerReferences?.length || (!attempt.materials.length && boxFiles.length)) return "refused"
        const ticket = current.captureContent()
        draft = { identity: Object.freeze(identity), draftRevision: ticket.revision, message: attempt.message,
          materials: attempt.materials, attachmentSnapshot: null }
        tickets.set(key, ticket)
      }
      if (source.mode === "now") modes.set(key, "now")
      if (isCurrent(draft.identity)) input.current().rememberPending({ ...source, runId: draft.identity.runId, messageId: draft.identity.intentId, message: draft.message, contentIntent: draft.draftRevision })
      const captured = draft, { runId } = captured.identity, earlier = sending.get(key)
      const hashing = "bodyIdentity" in captured ? Promise.resolve(captured)
        : encodeSteerBodyIdentity(captured.message, captured.materials).then((bodyIdentity) => {
          const ready = Object.freeze({ ...captured, bodyIdentity })
          cached.set(key, ready)
          return ready
        })
      const task = async () => {
        const ready = await hashing
        return options.resend ? resendOnce(ready) : actions.submit(ready, first)
      }
      // A first send takes its place in the run's line before anything is awaited, so two messages sent
      // in the same instant keep their order whichever hash ends first; a hash that fails gives its place
      // to the next one. Anything later for the same message waits for the other window BEFORE that line,
      // so other messages do not wait with it.
      // RETIRED HERE: joining the line only after the hash.
      const work = first ? inLine(runId, () => alone(captured.identity, task))
        : Promise.resolve(earlier).then(() => alone(captured.identity, () => inLine(runId, task)))
      const settled = work.then(() => undefined, () => undefined)
      sending.set(key, settled)
      void settled.then(() => { if (sending.get(key) === settled) sending.delete(key) })
      // The line awaits the hash later; a failure meanwhile is handled there.
      hashing.catch(() => undefined)
      const delivery = await work
      if (delivery === "indeterminate") uncertain.add(key)
      else uncertain.delete(key)
      return delivery
    } catch { uncertain.add(key); return "indeterminate" }
  }
  /** The person deleted an unconfirmed message: it is not offered again, here or after a restart. */
  async function letGo(attempt: Pick<CodevalancheComposerSteerAttempt, "runId" | "messageId">): Promise<void> {
    const { identity } = input.current(), key = ticketKey({ ...identity, runId: attempt.runId, intentId: attempt.messageId })
    letGoHere.add(key)
    uncertain.delete(key)
    // One the storage kept is let go again at the next recovery.
    await Promise.allSettled([outbox.letGo(JSON.stringify([namespace(identity), attempt.messageId]))])
  }
  return { submit, recover, letGo, dispose() {
    active = false
    leave()
    // A message on its way still has its answer to save: a refusal that cannot be saved reads as "maybe sent",
    // and its words went neither to the queue nor back to the box. A send ends by itself (request and storage time out).
    if (storage instanceof IndexedDbSteerClientStorage) void Promise.all(sending.values()).then(() => storage.close()).catch(() => undefined)
  } }
}
