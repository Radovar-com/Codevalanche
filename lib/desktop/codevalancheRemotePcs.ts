/**
 * Calculatoare (several PCs, part 4, 18 Dec 2026): the renderer's side of the
 * `remotePcs.*` commands. Every answer is checked against the contract
 * (`host-contract/codevalancheDesktopHostRemotePcsSchemas.ts`) before anything
 * shows it; an answer that does not fit is a failure, never a guess.
 *
 * One shared list for every surface (Settings and the sidebar picker): it is
 * read while at least one surface watches and the window is visible, every
 * 5 s, and the shell paces the network itself, so two surfaces cost one read
 * per PC. With the `remotePcs` switch off the shell answers `enabled: false`
 * and every surface draws nothing; the switch is not turned on while the app
 * runs (an environment override or a new build does it), so an OFF answer also
 * ends the reading for the life of the page.
 *
 * Remote conversations are memory only: they are kept here, per PC, for as
 * long as the page lives, and never written anywhere.
 *
 * Part 5 (writes): Send, Stop and the answers go through the shell, which
 * mints the command id and finds the folder and model. A Send whose fate is
 * unknown comes back as `pc_command_unsent` with its command id: the view
 * keeps it as a quiet pending line with Resend and Discard.
 */
import {
  isCodevalancheDesktopHostRemotePcsActionResult,
  isCodevalancheDesktopHostRemotePcsCheckResult,
  isCodevalancheDesktopHostRemotePcsConnectResult,
  isCodevalancheDesktopHostRemotePcsConversationsResult,
  isCodevalancheDesktopHostRemotePcsListResult,
  isCodevalancheDesktopHostRemotePcsFollowResult,
  isCodevalancheDesktopHostRemotePcsForgetResult,
  type CodevalancheDesktopHostRemotePcsForgetResult,
  isCodevalancheDesktopHostRemotePcsPendingResult,
  isCodevalancheDesktopHostRemotePcsStartResult,
  type CodevalancheDesktopHostRemotePcsStartResult,
  isCodevalancheDesktopHostRemotePcsWriteResult,
  type CodevalancheDesktopHostRemotePcsActionResult,
  type CodevalancheDesktopHostRemotePcsFollowResult,
  type CodevalancheDesktopHostRemotePcsPendingResult,
  type CodevalancheDesktopHostRemotePcsWriteResult,
  type CodevalancheRemotePcAnswers,
  type CodevalancheRemotePcApprovalDecision,
  type CodevalancheDesktopHostRemotePcsCheckResult,
  type CodevalancheDesktopHostRemotePcsConnectResult,
  type CodevalancheDesktopHostRemotePcsConversationsResult,
  type CodevalancheDesktopHostRemotePcsListResult,
  type CodevalancheRemotePcLoad,
  type CodevalancheRemotePcRow,
} from "./host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"

export type {
  CodevalancheDesktopHostRemotePcsFollowResult,
  CodevalancheDesktopHostRemotePcsStartResult,
  CodevalancheDesktopHostRemotePcsWriteResult,
  CodevalancheRemotePcCannotRun,
  CodevalancheRemotePcPlaceReason,
  CodevalancheRemotePcAnswers,
  CodevalancheRemotePcApproval,
  CodevalancheRemotePcApprovalDecision,
  CodevalancheRemotePcQuestion,
  CodevalancheRemotePcConversation,
  CodevalancheRemotePcLoad,
  CodevalancheRemotePcRow,
  CodevalancheRemotePcState,
  CodevalancheRemotePcWorkspace,
} from "./host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"

/** `window.codevalancheDesktop.remotePcs` as the shell's bridge offers it. */
export type CodevalancheRemotePcsApi = {
  list(): Promise<unknown>
  connect(key: string): Promise<unknown>
  check(pcId: string): Promise<unknown>
  rename(pcId: string, name: string): Promise<unknown>
  forget(pcId: string): Promise<unknown>
  readConversations(pcId: string): Promise<unknown>
  send(pcId: string, conversationId: string, text: string): Promise<unknown>
  stop(pcId: string, runId: string): Promise<unknown>
  answerApproval(pcId: string, runId: string, approvalId: string, decision: CodevalancheRemotePcApprovalDecision): Promise<unknown>
  answerQuestion(pcId: string, runId: string, requestId: string, answers: CodevalancheRemotePcAnswers): Promise<unknown>
  followRun(pcId: string, runId: string): Promise<unknown>
  pendingCommands(pcId: string): Promise<unknown>
  resend(pcId: string, commandId: string): Promise<unknown>
  discard(pcId: string, commandId: string): Promise<unknown>
  startRun(target: string, projectRoot: string, modelId: string, text: string): Promise<unknown>
}

const METHODS = [
  "list", "connect", "check", "rename", "forget", "readConversations",
  "send", "stop", "answerApproval", "answerQuestion", "followRun", "pendingCommands", "resend", "discard", "startRun",
] as const

/** The bridge in this page, or `null` (a web build, an older shell). */
export function readCodevalancheRemotePcsApi(scope: unknown = globalThis): CodevalancheRemotePcsApi | null {
  const desktop = (scope as { codevalancheDesktop?: { remotePcs?: Record<string, unknown> } } | null)?.codevalancheDesktop
  const api = desktop?.remotePcs
  if (!api || typeof api !== "object" || !METHODS.every((name) => typeof api[name] === "function")) return null
  return api as unknown as CodevalancheRemotePcsApi
}

const INVALID = Object.freeze({ ok: false, error: "remote_pcs_result_invalid" }) as { ok: false; error: never }

async function checked<T>(call: () => Promise<unknown>, guard: (value: unknown) => value is T): Promise<T> {
  // Every result type is a union with an `{ ok: false; error }` arm, so the
  // closed refusal word stands for T.
  const invalid = INVALID as unknown as T
  try {
    const value = await call()
    return guard(value) ? value : invalid
  } catch {
    return invalid
  }
}

/** The validated client over one bridge. */
export function createCodevalancheRemotePcsClient(api: CodevalancheRemotePcsApi) {
  return {
    list: (): Promise<CodevalancheDesktopHostRemotePcsListResult> => checked(() => api.list(), isCodevalancheDesktopHostRemotePcsListResult),
    connect: (key: string): Promise<CodevalancheDesktopHostRemotePcsConnectResult> =>
      checked(() => api.connect(key), isCodevalancheDesktopHostRemotePcsConnectResult),
    check: (pcId: string): Promise<CodevalancheDesktopHostRemotePcsCheckResult> =>
      checked(() => api.check(pcId), isCodevalancheDesktopHostRemotePcsCheckResult),
    rename: (pcId: string, name: string): Promise<CodevalancheDesktopHostRemotePcsActionResult> =>
      checked(() => api.rename(pcId, name), isCodevalancheDesktopHostRemotePcsActionResult),
    forget: (pcId: string): Promise<CodevalancheDesktopHostRemotePcsForgetResult> =>
      checked(() => api.forget(pcId), isCodevalancheDesktopHostRemotePcsForgetResult),
    readConversations: (pcId: string): Promise<CodevalancheDesktopHostRemotePcsConversationsResult> =>
      checked(() => api.readConversations(pcId), isCodevalancheDesktopHostRemotePcsConversationsResult),
    send: (pcId: string, conversationId: string, text: string): Promise<CodevalancheDesktopHostRemotePcsWriteResult> =>
      checked(() => api.send(pcId, conversationId, text), isCodevalancheDesktopHostRemotePcsWriteResult),
    stop: (pcId: string, runId: string): Promise<CodevalancheDesktopHostRemotePcsWriteResult> =>
      checked(() => api.stop(pcId, runId), isCodevalancheDesktopHostRemotePcsWriteResult),
    answerApproval: (pcId: string, runId: string, approvalId: string, decision: CodevalancheRemotePcApprovalDecision): Promise<CodevalancheDesktopHostRemotePcsWriteResult> =>
      checked(() => api.answerApproval(pcId, runId, approvalId, decision), isCodevalancheDesktopHostRemotePcsWriteResult),
    answerQuestion: (pcId: string, runId: string, requestId: string, answers: CodevalancheRemotePcAnswers): Promise<CodevalancheDesktopHostRemotePcsWriteResult> =>
      checked(() => api.answerQuestion(pcId, runId, requestId, answers), isCodevalancheDesktopHostRemotePcsWriteResult),
    followRun: (pcId: string, runId: string): Promise<CodevalancheDesktopHostRemotePcsFollowResult> =>
      checked(() => api.followRun(pcId, runId), isCodevalancheDesktopHostRemotePcsFollowResult),
    pendingCommands: (pcId: string): Promise<CodevalancheDesktopHostRemotePcsPendingResult> =>
      checked(() => api.pendingCommands(pcId), isCodevalancheDesktopHostRemotePcsPendingResult),
    resend: (pcId: string, commandId: string): Promise<CodevalancheDesktopHostRemotePcsWriteResult> =>
      checked(() => api.resend(pcId, commandId), isCodevalancheDesktopHostRemotePcsWriteResult),
    discard: (pcId: string, commandId: string): Promise<CodevalancheDesktopHostRemotePcsActionResult> =>
      checked(() => api.discard(pcId, commandId), isCodevalancheDesktopHostRemotePcsActionResult),
    startRun: (target: string, projectRoot: string, modelId: string, text: string): Promise<CodevalancheDesktopHostRemotePcsStartResult> =>
      checked(() => api.startRun(target, projectRoot, modelId, text), isCodevalancheDesktopHostRemotePcsStartResult),
  }
}

export type CodevalancheRemotePcsClient = ReturnType<typeof createCodevalancheRemotePcsClient>

/** The settings key of the one sentence a failed paste is told with. */
export function codevalancheRemotePcConnectErrorKey(error: string): string {
  switch (error) {
    case "pc_key_expired": return "settings.remotePcs.error.keyExpired"
    case "pc_key_version": return "settings.remotePcs.error.keyVersion"
    case "pc_unreachable": return "settings.remotePcs.error.unreachable"
    case "pc_wrong_identity": return "settings.remotePcs.error.wrongPc"
    case "pc_key_refused": return "settings.remotePcs.error.keyRefused"
    case "pc_update_host": return "settings.remotePcs.error.updateHost"
    case "pc_turned_off_on_host": return "settings.remotePcs.error.turnedOffOnHost"
    case "pc_key_invalid": return "settings.remotePcs.error.keyInvalid"
    default: return "settings.remotePcs.error.connectFailed"
  }
}

/** The status words of a state, as a settings key. */
export function codevalancheRemotePcStateKey(state: CodevalancheRemotePcRow["state"]): string {
  switch (state) {
    case "connected": return "settings.remotePcs.state.connected"
    case "reconnecting": return "settings.remotePcs.state.reconnecting"
    case "offline": return "settings.remotePcs.state.offline"
    case "waitingForApproval": return "settings.remotePcs.state.waiting"
    case "removed": return "settings.remotePcs.state.removed"
    case "notApproved": return "settings.remotePcs.state.notApproved"
    case "updateHost": return "settings.remotePcs.state.updateHost"
    case "clockSkew": return "settings.remotePcs.state.clockSkew"
    case "turnedOffOnHost": return "settings.remotePcs.state.turnedOffOnHost"
  }
}

export type CodevalancheRemotePcTone = "success" | "warning" | "neutral" | "danger"

/** Green connected, amber while it may still come right, grey otherwise. */
export function codevalancheRemotePcTone(state: CodevalancheRemotePcRow["state"]): CodevalancheRemotePcTone {
  if (state === "connected") return "success"
  if (state === "reconnecting" || state === "waitingForApproval" || state === "clockSkew") return "warning"
  if (state === "removed" || state === "notApproved" || state === "updateHost") return "danger"
  return "neutral"
}

/** The load chip's tone: red only when the other PC is overloaded. */
export function codevalancheRemotePcLoadTone(load: CodevalancheRemotePcLoad): CodevalancheRemotePcTone {
  return load.overall === "severe" ? "danger" : "warning"
}

/** A snapshot older than this shows "—" with its age. */
export const CODEVALANCHE_REMOTE_PC_LOAD_STALE_MS = 15_000

export function readCodevalancheRemotePcLoad(row: CodevalancheRemotePcRow): CodevalancheRemotePcLoad | null {
  return "load" in row && row.load ? row.load : null
}

export function isCodevalancheRemotePcLoadStale(load: CodevalancheRemotePcLoad, now: number): boolean {
  return now - load.receivedAt > CODEVALANCHE_REMOTE_PC_LOAD_STALE_MS
}

// ---------------------------------------------------------------------------
// The shared list
// ---------------------------------------------------------------------------

export type CodevalancheRemotePcsSnapshot = {
  /** null until the first answer; false: switched off, or no such shell. */
  readonly enabled: boolean | null
  readonly pcs: readonly CodevalancheRemotePcRow[]
}

const LIST_POLL_MS = 5_000
const OFF: CodevalancheRemotePcsSnapshot = Object.freeze({ enabled: false, pcs: Object.freeze([]) })
const UNKNOWN: CodevalancheRemotePcsSnapshot = Object.freeze({ enabled: null, pcs: Object.freeze([]) })

type Listener = () => void
type Poller = (task: () => Promise<void>, delayMs: number) => () => void

let snapshot: CodevalancheRemotePcsSnapshot = UNKNOWN
const listeners = new Set<Listener>()
let stopPolling: (() => void) | null = null
let reading: Promise<void> | null = null
let settledOff = false
let apiReader: () => CodevalancheRemotePcsApi | null = () => readCodevalancheRemotePcsApi()
let poller: Poller = (task, delayMs) => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const run = async () => {
    if (stopped) return
    if (typeof document === "undefined" || document.visibilityState !== "hidden") await task()
    if (!stopped) timer = setTimeout(() => void run(), delayMs)
  }
  void run()
  return () => {
    stopped = true
    if (timer !== null) clearTimeout(timer)
  }
}

function publish(next: CodevalancheRemotePcsSnapshot) {
  snapshot = next
  for (const listener of listeners) listener()
}

/** Read the list now (shared: a read already under way is joined). */
export function refreshCodevalancheRemotePcs(): Promise<void> {
  if (reading) return reading
  const api = apiReader()
  if (!api) {
    settledOff = true
    publish(OFF)
    return Promise.resolve()
  }
  reading = createCodevalancheRemotePcsClient(api).list().then((answer) => {
    // A failed read keeps the rows last seen: the next one decides.
    if (answer.ok) publish({ enabled: answer.enabled, pcs: answer.pcs })
    else if (snapshot.enabled === null) publish(OFF)
    if (answer.ok && !answer.enabled) {
      settledOff = true
      stopPolling?.()
      stopPolling = null
    }
  }).finally(() => { reading = null })
  return reading
}

export function subscribeCodevalancheRemotePcs(listener: Listener): () => void {
  listeners.add(listener)
  if (listeners.size === 1 && !stopPolling && !settledOff) stopPolling = poller(refreshCodevalancheRemotePcs, LIST_POLL_MS)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && stopPolling) {
      stopPolling()
      stopPolling = null
    }
  }
}

export function readCodevalancheRemotePcsSnapshot(): CodevalancheRemotePcsSnapshot {
  return snapshot
}

/** Test and Vitrina seam: the bridge, the poll, and a fresh start. */
export function resetCodevalancheRemotePcsForTests(options: {
  readonly api?: () => CodevalancheRemotePcsApi | null
  readonly poller?: Poller
} = {}) {
  stopPolling?.()
  stopPolling = null
  listeners.clear()
  reading = null
  settledOff = false
  snapshot = UNKNOWN
  apiReader = options.api ?? (() => readCodevalancheRemotePcsApi())
  if (options.poller) poller = options.poller
}

/** The bridge the shared list reads (so a surface's actions use the same one). */
export function readCodevalancheRemotePcsClient(): CodevalancheRemotePcsClient | null {
  const api = apiReader()
  return api ? createCodevalancheRemotePcsClient(api) : null
}
