import { encodeSteerBodyIdentity, type SteerReceipt } from "@/lib/agent/codevalancheSteerWire"
import { IndexedDbSteerClientStorage } from "@/lib/agent/codevalancheSteerClientIndexedDb"
import { createSteerClientOutbox, isSteerClientRecordTerminal } from "@/lib/agent/codevalancheSteerClientOutbox"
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
const AGENT_CHAT_STEER_REQUEST_TIMEOUT_MS = 20_000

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
    if (!active || input.isScopeCurrent?.() === false) return false
    const state = input.current(), now = state.identity
    return state.canUseRun(id.runId) && id.authorityKey === now.authorityKey && id.tenantId === now.tenantId && id.userId === now.userId
      && id.workspaceId === now.workspaceId && id.conversationId === now.conversationId
      && (!now.runId || id.runId === now.runId) && id.harnessId === now.harnessId
      && id.driverId === now.driverId && id.accountKey === now.accountKey && id.modelId === now.modelId
  }
  // Stop-and-redirect is how a message is delivered, not what it is: kept
  // beside the durable record, by its identity, for its send only.
  const modes = new Map<string, "now">()
  const outbox = createSteerClientOutbox({ storage, isCurrent,
    ack: createSteerClientHttpReceiptPort({ isCurrent, fetchImpl: input.fetchImpl, signal: () => studioRequestSignal(requestTimeoutMs),
      modeOf: (record) => modes.get(ticketKey(record.identity)) }) })
  /**
   * B1/B3: ONE line per run. Steers to a run go out in the order they were
   * sent, each after the one before it has its answer, and every one of them
   * waits for the recovery that is reconciling this conversation's older
   * intents -- so a new message is held behind recovery, never refused by it.
   */
  let recovery: Promise<void> = Promise.resolve()
  const lines = new Map<string, Promise<void>>()
  const sending = new Set<string>()
  function inLine<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const earlier = lines.get(runId) ?? Promise.resolve()
    const run = Promise.all([earlier, recovery]).then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    lines.set(runId, tail)
    void tail.then(() => { if (lines.get(runId) === tail) lines.delete(runId) })
    return run
  }
  const actions = createAgentChatSteerOutboxActions({ outbox, projectAccepted(draft, result) {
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
      if (!isCurrent(record.identity)) continue
      // The steer this tab is sending right now answers for itself.
      if (sending.has(ticketKey(record.identity))) continue
      cached.set(ticketKey(record.identity), record)
      const before = input.current().readComposer()
      if (ticket.revision === record.draftRevision && ticket.isContentCurrent() && !hasMaterial(before) && boxHolds(before.agentPrompt, record.message)) tickets.set(ticketKey(record.identity), ticket)
      const result = await outbox.reconcile(record.key)
      if (!isCurrent(record.identity)) continue
      if (result.kind === "accepted") {
        await actions.adopt(result, record)
        continue
      }
      const attempt = { runId: record.identity.runId, messageId: record.identity.intentId, message: record.message }
      // Another window can settle the intent while this lookup is in flight.
      if (result.record.phase === "accepted" || isSteerClientRecordTerminal(result.record)) {
        uncertain.delete(ticketKey(record.identity))
        input.current().forgetPending(attempt)
        continue
      }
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
        const ownsContent = ticket.revision === record.draftRevision && ticket.isContentCurrent()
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
    if (selected.runId && selected.runId !== attempt.runId) return "indeterminate"
    const identity: SteerClientIdentity = { ...selected, runId: attempt.runId, intentId: attempt.messageId }
    let key = ticketKey(identity), draft = cached.get(key)
    if (!draft) {
      const revision = current.captureContent().revision
      const prior = [...cached.entries()].find(([candidate, value]) => value.draftRevision === revision && uncertain.has(candidate)
        && isCurrent(value.identity) && value.identity.runId === attempt.runId && value.message === attempt.message
        && JSON.stringify(value.materials) === JSON.stringify(attempt.materials))
      if (prior) { key = prior[0]; draft = prior[1] }
    }
    if (options.resend && !draft) return "indeterminate"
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
        const captured = { identity: Object.freeze(identity), draftRevision: ticket.revision, message: attempt.message,
          materials: attempt.materials, attachmentSnapshot: null }
        const bodyIdentity = await encodeSteerBodyIdentity(captured.message, captured.materials)
        draft = Object.freeze({ ...captured, bodyIdentity })
        cached.set(key, draft); tickets.set(key, ticket)
      }
      if (source.mode === "now") modes.set(key, "now")
      if (isCurrent(draft.identity)) input.current().rememberPending({ ...source, runId: draft.identity.runId, messageId: draft.identity.intentId, message: draft.message, contentIntent: draft.draftRevision })
      const ready = draft
      const delivery = await inLine(ready.identity.runId, async () => {
        sending.add(key)
        try { return await actions.submit(ready) } finally { sending.delete(key) }
      })
      if (delivery === "indeterminate") uncertain.add(key)
      else uncertain.delete(key)
      return delivery
    } catch { uncertain.add(key); return "indeterminate" }
  }
  return { submit, recover, dispose() {
    active = false
    if (storage instanceof IndexedDbSteerClientStorage) void storage.close().catch(() => undefined)
  } }
}
