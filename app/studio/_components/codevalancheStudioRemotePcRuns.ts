/**
 * Several PCs, part 5 (18 Dec 2026): writing in another PC's conversation.
 *
 * One live state per remote conversation, in memory only: the message being
 * sent, the run it started and what that run streams back (answer, an open
 * approval or question, its end), a Send whose fate is unknown (Resend /
 * Discard), and one quiet note when something did not go through. The shell
 * does the work (`remotePcs.send/stop/answerApproval/answerQuestion/followRun/
 * resend/discard`); this module only sequences the calls and keeps the state
 * the view draws. When the run ends the other PC's catalog is read again, and
 * the live part goes away once the transcript there has it.
 */
import type {
  CodevalancheDesktopHostRemotePcsWriteResult,
  CodevalancheRemotePcAnswers,
  CodevalancheRemotePcApproval,
  CodevalancheRemotePcApprovalDecision,
  CodevalancheRemotePcPlaceReason,
  CodevalancheRemotePcQuestion,
  CodevalancheRemotePcsClient,
} from "@/lib/desktop/codevalancheRemotePcs"

export type CodevalancheStudioRemoteRunNote =
  | "notSent"
  | "refused"
  | "conversationGone"
  | "failed"
  | "stopped"

export type CodevalancheStudioRemoteRun = {
  /** The message as typed, shown under the transcript until the catalog has it. */
  readonly prompt: string | null
  readonly sending: boolean
  readonly runId: string | null
  readonly answer: string
  readonly approval: CodevalancheRemotePcApproval | null
  readonly question: CodevalancheRemotePcQuestion | null
  /** A Send that may not have arrived: the user resends or discards it. */
  readonly pending: { readonly commandId: string } | null
  readonly note: CodevalancheStudioRemoteRunNote | null
  /** An answer (Stop, approval, question) is on its way: its buttons wait. */
  readonly answering: boolean
  /** Part 6: why this run went to this PC (Run on: Automatic, or chosen). */
  readonly placed: CodevalancheRemotePcPlaceReason | null
}

const IDLE: CodevalancheStudioRemoteRun = Object.freeze({
  prompt: null, sending: false, runId: null, answer: "", approval: null, question: null, pending: null, note: null, answering: false, placed: null,
})

const runs = new Map<string, CodevalancheStudioRemoteRun>()
const listeners = new Set<() => void>()
const following = new Set<string>()

const keyOf = (pcId: string, conversationId: string) => `${pcId}/${conversationId}`

export function readCodevalancheStudioRemoteRun(pcId: string | null, conversationId: string | null): CodevalancheStudioRemoteRun {
  if (!pcId || !conversationId) return IDLE
  return runs.get(keyOf(pcId, conversationId)) ?? IDLE
}

export function subscribeCodevalancheStudioRemoteRuns(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function update(key: string, change: (current: CodevalancheStudioRemoteRun) => CodevalancheStudioRemoteRun) {
  const next = change(runs.get(key) ?? IDLE)
  if (next === IDLE || (!next.prompt && !next.runId && !next.pending && !next.note && !next.sending)) runs.delete(key)
  else runs.set(key, next)
  for (const listener of listeners) listener()
}

export type CodevalancheStudioRemoteRunDeps = {
  readonly client: CodevalancheRemotePcsClient
  /** Read the other PC's catalog again (the run ended: its transcript has the answer). */
  readonly refreshCatalog: (pcId: string) => Promise<void>
  /** Pause between follow reads after a failed one. */
  readonly sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function noteOf(result: Extract<CodevalancheDesktopHostRemotePcsWriteResult, { ok: false }>): CodevalancheStudioRemoteRunNote {
  if (result.error === "pc_command_refused") return "refused"
  if (result.error === "pc_conversation_unknown") return "conversationGone"
  return "notSent"
}

/** Apply a Send's (or a resend's) answer, and start following the run it started. */
function settleSend(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, result: CodevalancheDesktopHostRemotePcsWriteResult) {
  const key = keyOf(pcId, conversationId)
  if (result.ok) {
    update(key, (current) => ({ ...current, sending: false, pending: null, note: null, runId: result.runId ?? null, answer: "", approval: null, question: null }))
    if (result.runId) void followCodevalancheStudioRemoteRun(deps, pcId, conversationId, result.runId)
    else void deps.refreshCatalog(pcId)
    return
  }
  if (result.error === "pc_command_unsent" && "commandId" in result) {
    update(key, (current) => ({ ...current, sending: false, pending: { commandId: result.commandId }, note: null }))
    return
  }
  // Nothing ran: the message goes back to the composer, with one quiet line.
  update(key, (current) => ({ ...current, sending: false, prompt: null, pending: null, note: noteOf(result) }))
}

/** Send a message in one of the other PC's conversations. Returns false when it did not leave (the text stays in the composer). */
export async function sendCodevalancheStudioRemoteMessage(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, text: string): Promise<boolean> {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key) ?? IDLE
  if (current.sending || current.pending || current.runId) return false
  update(key, () => ({ ...IDLE, prompt: text, sending: true }))
  const result = await deps.client.send(pcId, conversationId, text)
  settleSend(deps, pcId, conversationId, result)
  return result.ok || (!result.ok && result.error === "pc_command_unsent")
}

export async function resendCodevalancheStudioRemoteMessage(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string): Promise<string | null> {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key)
  if (!current?.pending || current.sending) return null
  update(key, (run) => ({ ...run, sending: true }))
  const result = await deps.client.resend(pcId, current.pending.commandId)
  settleSend(deps, pcId, conversationId, result)
  return result.ok || result.error === "pc_command_unsent" ? null : current.prompt
}

/** Give up on a Send whose fate is unknown; returns its text for the composer. */
export async function discardCodevalancheStudioRemoteMessage(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string): Promise<string | null> {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key)
  if (!current?.pending || current.sending) return null
  // Resend and discard share one decision, even if the user switches chats.
  update(key, run => ({ ...run, sending: true }))
  const result = await deps.client.discard(pcId, current.pending.commandId).catch(() => null)
  if (runs.get(key)?.pending !== current.pending) return null
  if (!result?.ok) {
    update(key, run => ({ ...run, sending: false }))
    return null
  }
  update(key, () => IDLE)
  return current.prompt
}

export async function stopCodevalancheStudioRemoteRun(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string): Promise<void> {
  const key = keyOf(pcId, conversationId)
  const runId = runs.get(key)?.runId
  if (!runId || runs.get(key)?.answering) return
  update(key, (current) => ({ ...current, answering: true }))
  const result = await deps.client.stop(pcId, runId)
  update(key, (current) => current.runId === runId
    ? { ...current, answering: false, note: result.ok ? null : noteOf(result) }
    : current)
}

export async function answerCodevalancheStudioRemoteApproval(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, decision: CodevalancheRemotePcApprovalDecision): Promise<void> {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key)
  if (!current?.runId || !current.approval) return
  const approvalId = current.approval.approvalId
  update(key, (run) => ({ ...run, answering: true }))
  const result = await deps.client.answerApproval(pcId, current.runId, approvalId, decision)
  update(key, (run) => ({
    ...run,
    answering: false,
    approval: result.ok && run.approval?.approvalId === approvalId ? null : run.approval,
    note: result.ok ? null : "notSent",
  }))
}

export async function answerCodevalancheStudioRemoteQuestion(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, answers: CodevalancheRemotePcAnswers): Promise<void> {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key)
  if (!current?.runId || !current.question) return
  const requestId = current.question.requestId
  update(key, (run) => ({ ...run, answering: true }))
  const result = await deps.client.answerQuestion(pcId, current.runId, requestId, answers)
  update(key, (run) => ({
    ...run,
    answering: false,
    question: result.ok && run.question?.requestId === requestId ? null : run.question,
    note: result.ok ? null : "notSent",
  }))
}

/** Read the run's events until it ends (each read waits on the shell up to 8 s). */
export async function followCodevalancheStudioRemoteRun(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, runId: string): Promise<void> {
  const key = keyOf(pcId, conversationId)
  const followKey = `${key}/${runId}`
  if (following.has(followKey)) return
  following.add(followKey)
  const sleep = deps.sleep ?? defaultSleep
  let failures = 0
  try {
    while (runs.get(key)?.runId === runId) {
      const result = await deps.client.followRun(pcId, runId)
      if (runs.get(key)?.runId !== runId) return
      if (!result.ok) {
        if (result.error === "pc_unknown") { update(key, () => IDLE); return }
        failures += 1
        await sleep(Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5)))
        continue
      }
      failures = 0
      update(key, (current) => ({ ...current, answer: result.answer, approval: result.approval, question: result.question }))
      if (result.ended) {
        await deps.refreshCatalog(pcId)
        // The transcript now carries the message and the answer: the live part goes.
        update(key, () => result.ended === "finished" ? IDLE : { ...IDLE, note: result.ended === "cancelled" ? "stopped" : "failed" })
        return
      }
    }
  } finally {
    following.delete(followKey)
  }
}

/**
 * A new conversation's first run that `remotePcs.startRun` started on that PC:
 * it lives on as this remote conversation, followed like any other run.
 */
export function adoptCodevalancheStudioRemoteRun(deps: CodevalancheStudioRemoteRunDeps, pcId: string, conversationId: string, input: {
  readonly prompt: string
  readonly runId: string
  readonly placed: CodevalancheRemotePcPlaceReason
}) {
  update(keyOf(pcId, conversationId), () => ({ ...IDLE, prompt: input.prompt, runId: input.runId, placed: input.placed }))
  void followCodevalancheStudioRemoteRun(deps, pcId, conversationId, input.runId)
}

/** Drop the quiet note (the user typed again, or opened another conversation). */
export function clearCodevalancheStudioRemoteRunNote(pcId: string, conversationId: string) {
  const key = keyOf(pcId, conversationId)
  const current = runs.get(key)
  if (current?.note) update(key, (run) => ({ ...run, note: null }))
}

export function resetCodevalancheStudioRemoteRunsForTests() {
  runs.clear()
  following.clear()
  for (const listener of listeners) listener()
}
