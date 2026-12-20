import { AsyncLocalStorage } from "node:async_hooks"
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"
import {
  buildCodevalancheHarnessSteerDeliveredEnvelope,
  buildCodevalancheHarnessSteerPickedUpEnvelope,
  createCodevalancheSteerPickupTracker,
  type CodevalancheSteerPickup,
} from "../agent/codevalancheAgentHarnessTelemetry.ts"
import { buildCodevalancheSteerNativeAcceptanceEvidence, readCodevalancheSteerNativeIntentKey } from "./codevalancheSteerNativeProvenance.ts"
import { CodevalancheDesktopCodexCliAppServerProcessError, type CodevalancheDesktopCodexCliAppServerSession } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import type { CodexCliFollowUpDelivery } from "./codexCliLiveInputRegistry.ts"
import type { CodevalancheDesktopNativeAttachment } from "./chat/index.ts"
import { buildCodexCliAttachmentTurnInput } from "./chat/codexCliAttachmentInput.ts"
import { buildCodexCliNativeInput } from "./codexCliRunAdmission.ts"
import { isRecord } from "./codexCliRunNotificationProjection.ts"
import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"

/**
 * C1/C2 (owner, 22 Oct 2026): what Codex did with each message steered into
 * the turn, by the `clientUserMessageId` the app gave it.
 *
 * `turn/steer` only says the app-server ACCEPTED the input into the active
 * turn. Codex records it into the model's input at its next sampling step and
 * echoes it then as a `userMessage` item whose `clientId` is that id (upstream
 * app-server `turn_steer.rs`). A steer accepted just before the turn finished
 * is still recorded (the finishing turn drains its pending input into history)
 * and echoed, but no sampling follows it: the turn completes and nobody
 * answers. The ledger tells the two apart, so the run can start one more turn
 * instead of ending with the person's message unanswered.
 *
 * Builds that never put a `clientId` on a `userMessage` item still echo each
 * steer as a text-only `userMessage`; there the first unechoed steer with the
 * same words is the one echoed. With no echo at all, the oldest reading
 * stands: an `agentMessage` completed after the acceptance answered it, and
 * no continuation is started (nothing says the turn left it unanswered).
 */
export type CodexSteerAck = {
  readonly clientId: string
  readonly messageId: string
  /** The turn `turn/steer` named as its `expectedTurnId`. */
  readonly turnId: string
}

function readCodexUserMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text.trim()
  if (!Array.isArray(item.content)) return ""
  return item.content.map((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "").join("").trim()
}

export type CodexSteerAckHandle = {
  /** The app-server answered with this turn's id. */
  readonly accept: () => void
  /** No answer (or a different turn): delivery is unknown; a later echo still counts. */
  readonly indeterminate: (onLateEcho: (echoTurnId: string | null) => void) => void
  /** Refused, or the run may no longer act on it: forgotten. */
  readonly refuse: () => void
  /** The echo already arrived (it can precede the request's own continuation). */
  readonly echoed: () => string | null | undefined
}

export function createCodexSteerAckLedger() {
  type Entry = CodexSteerAck & {
    readonly text: string
    state: "sending" | "accepted" | "indeterminate"
    /** Undefined until echoed; the echo's turn (or null when it named none) after. */
    echoTurnId: string | null | undefined
    answered: boolean
    continued: boolean
    onLateEcho: ((echoTurnId: string | null) => void) | null
  }
  const entries = new Map<string, Entry>()
  const sending = new Set<Promise<void>>()
  let echoSupported = false
  return {
    /** True once this app-server put `clientId` on a `userMessage` item. */
    echoSupported: () => echoSupported,
    begin(ack: CodexSteerAck & { readonly text: string }): CodexSteerAckHandle {
      let settle!: () => void
      const settled = new Promise<void>((resolve) => { settle = resolve })
      sending.add(settled)
      void settled.then(() => sending.delete(settled))
      const entry: Entry = { clientId: ack.clientId, messageId: ack.messageId, turnId: ack.turnId, text: ack.text.trim(), state: "sending", echoTurnId: undefined, answered: false, continued: false, onLateEcho: null }
      entries.set(ack.clientId, entry)
      return {
        accept() { if (entries.get(ack.clientId) === entry) entry.state = "accepted"; settle() },
        indeterminate(onLateEcho) {
          if (entries.get(ack.clientId) === entry) {
            entry.state = "indeterminate"
            // The echo can beat the expiry of its own request: it is late anyway.
            if (entry.echoTurnId !== undefined) onLateEcho(entry.echoTurnId)
            else entry.onLateEcho = onLateEcho
          }
          settle()
        },
        refuse() { if (entries.get(ack.clientId) === entry) entries.delete(ack.clientId); settle() },
        echoed: () => entry.echoTurnId,
      }
    },
    /**
     * A root `userMessage` item. Returns the steer it echoes the first time it
     * is seen (null otherwise), and calls the late-echo hook of a steer whose
     * `turn/steer` answer never came.
     */
    observeUserMessage(item: Record<string, unknown>, turnId: string | null): CodexSteerAck | null {
      const raw = "clientId" in item ? item.clientId : "client_id" in item ? item.client_id : undefined
      if (raw !== undefined) echoSupported = true
      const clientId = typeof raw === "string" ? raw.trim() : ""
      let entry = clientId ? entries.get(clientId) : undefined
      if (!entry && raw === undefined && !echoSupported) {
        // A build without the client id: the steer's own words, oldest first.
        const text = readCodexUserMessageText(item)
        if (text) for (const candidate of entries.values()) {
          if (candidate.echoTurnId === undefined && candidate.text === text) { entry = candidate; break }
        }
      }
      if (!entry || entry.echoTurnId !== undefined) return null
      entry.echoTurnId = turnId
      // The echo is the moment Codex put the message into the model's input:
      // no output before it can have answered it, whatever the fallback read.
      entry.answered = false
      if (entry.state === "indeterminate" && entry.onLateEcho) {
        const late = entry.onLateEcho
        entry.onLateEcho = null
        late(turnId)
      }
      return { clientId: entry.clientId, messageId: entry.messageId, turnId: entry.turnId }
    },
    /**
     * The model produced something on the root thread. `agentMessageCompleted`
     * is the fallback reading for builds without the echo; with the echo, any
     * new model item that STARTS after it was sampled with the steer in input.
     */
    observeModelOutput(kind: "item_started" | "agent_message_completed") {
      for (const entry of entries.values()) {
        if (entry.answered) continue
        // After the echo, the next model output was sampled with the message in
        // its input. With no echo seen, only the oldest reading applies.
        if (entry.echoTurnId !== undefined || (!echoSupported && kind === "agent_message_completed" && entry.state === "accepted")) entry.answered = true
      }
    },
    /** True when the completed turn may owe an answer (including a steer still being sent). */
    mayOwe(turnId: string | null): boolean {
      for (const entry of entries.values()) {
        if (entry.turnId !== turnId || entry.answered || entry.continued) continue
        if (entry.state !== "indeterminate" || entry.echoTurnId !== undefined) return true
      }
      return false
    },
    /** Resolves when no `turn/steer` request is still waiting for its answer. */
    settled: () => Promise.all([...sending]).then(() => undefined),
    /**
     * The steers the completed turn accepted but never answered. Each batch is
     * taken once: a steer already given a continuation never gets a second.
     */
    takeUnanswered(turnId: string | null): readonly CodexSteerAck[] {
      const batch: CodexSteerAck[] = []
      for (const entry of entries.values()) {
        if (entry.turnId !== turnId || entry.answered || entry.continued) continue
        // Recorded and unanswered (its echo, with nothing sampled after it), or
        // accepted by a build that echoes client ids and never echoed this one.
        const owed = entry.echoTurnId !== undefined || (echoSupported && entry.state === "accepted")
        if (!owed) continue
        entry.continued = true
        batch.push({ clientId: entry.clientId, messageId: entry.messageId, turnId: entry.turnId })
      }
      return batch
    },
    /** Another continuation (the local one) already answers whatever this turn owes. */
    markContinued(turnId: string | null) {
      for (const entry of entries.values()) if (entry.turnId === turnId) entry.continued = true
    },
  }
}

/**
 * C1: the input of the one extra turn started for steers the finished turn
 * accepted and never answered. Codex has already recorded those messages in
 * the thread's history (the finishing turn drains its pending input), so
 * sending their words again would hand the model each message twice. An
 * empty `input` is not a turn Codex is known to start (its steer admission
 * refuses one with "input must not be empty", and a submitted user turn with
 * no items is not guaranteed to run), and a `turn/start` answered with no turn
 * behind it would leave the run waiting forever. The turn therefore carries
 * only this pointer at what is already there.
 */
/**
 * The `input` of one steer: what `turn/start` would carry for the same words
 * and files (`turn/steer` takes the same `UserInput` items, Codex 0.156.1
 * `TurnSteerParams`) -- images as `localImage`, documents as `mention` with
 * their paths after the words. Text alone stays the single text item.
 */
export function buildCodexSteerInput(message: string, attachments: readonly CodevalancheDesktopNativeAttachment[] = []): unknown[] {
  if (attachments.length === 0) return [{ type: "text", text: message, text_elements: [] }]
  const files = buildCodexCliAttachmentTurnInput(attachments)
  return buildCodexCliNativeInput({ modelPrompt: message, questionAnswerText: null, attachmentItems: files.items, fileReferenceText: files.fileReferenceText })
}

export const CODEX_STEER_CONTINUATION_INPUT = "Reply to the message I sent while you were finishing your previous answer. It is already in this conversation above; do not repeat work that is already done."


/**
 * One run's Codex steer delivery: `turn/steer`, its acceptance record, the
 * pickup record (C2) and the one extra turn a finished turn may owe (C1).
 * The provider supplies the run's live state; nothing here owns the process.
 */
export function createCodexSteerDelivery(input: {
  readonly runId: string
  readonly traceRunId: string
  readonly emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "stdout" | "evidence">
  readonly signal: AbortSignal
  readonly steerTimeoutMs: number
  readonly live: () => { session: CodevalancheDesktopCodexCliAppServerSession | null; threadId: string | null; turnId: string | null; terminalSettled: boolean }
  /** The run's connection gates, re-asked before each send. */
  readonly canDispatch: () => boolean
  /**
   * Stop and redirect only: whether the run can still start the message's
   * turn once the running one is stopped. Asked BEFORE `turn/interrupt`,
   * because after it a "no" leaves the turn stopped and the message unsent.
   */
  readonly canRedirect: () => boolean
  readonly assertSourceCurrent: () => void
  readonly send: <T>(write: () => T) => T
  readonly checkAuthority: () => boolean
}) {
  const steerPickups = createCodevalancheSteerPickupTracker()
  const steerAcks = createCodexSteerAckLedger()
  /** Stop and redirect: the interrupted turn, and the turn its message is owed. One at a time. */
  let redirect: { readonly turnId: string; readonly clientId: string; readonly input: unknown[]; readonly started: (turnId: string | null) => void } | null = null
  const emitPickup = (pickup: CodevalancheSteerPickup) => {
    traceCodevalancheRun(input.traceRunId, "follow_up.picked_up", {
      turnId: pickup.turnId,
      sameTurn: pickup.sameTurn,
      ...(pickup.evidenceKind ? { evidence: pickup.evidenceKind } : {}),
    })
    input.emit.stdout(`${buildCodevalancheHarnessSteerPickedUpEnvelope({
      source: "codex_cli",
      runId: input.runId,
      messageId: pickup.messageId,
      deliveredTurnId: pickup.deliveredTurnId,
      turnId: pickup.turnId,
      sameTurn: pickup.sameTurn,
      evidence: pickup.evidenceKind === "native_user_message_replay" ? { kind: "native_user_message_replay" } : {
        kind: "model_output_after_delivery",
        outputsAfterDelivery: pickup.outputsAfterDelivery,
      },
    })}\n`)
  }
  /** C2: the echo of the steer's client id is its pickup (none until it was delivered). */
  const emitSteerEcho = (ack: CodexSteerAck, echoTurnId: string | null) => {
    const pickup = steerPickups.noteNativeEcho({ messageId: ack.messageId, turnId: echoTurnId })
    if (pickup) emitPickup(pickup)
  }
  /**
   * STOP AND REDIRECT (Esc, then the message, in Codex's own TUI), as one
   * operation: `turn/interrupt` for the running turn, then -- once Codex says
   * that turn completed (`interrupted`) -- `turn/start` with the message on the
   * same thread and app-server session (`continueForRedirect`). Delivered when
   * the new turn exists; a turn that does not start in time stays
   * indeterminate and, if it starts later, is still recorded (as C3).
   */
  async function redirectNow(steer: { message: string; messageId: string; attachments?: readonly CodevalancheDesktopNativeAttachment[]
    session: CodevalancheDesktopCodexCliAppServerSession; threadId: string; turnId: string }): Promise<CodexCliFollowUpDelivery> {
    if (redirect) return { ok: false, error: "turn_rejected" }
    if (!input.canDispatch()) return { ok: false, error: "run_not_live" }
    // Decided before the interrupt, not after it. RETIRED HERE: the only check
    // was the run's `blocked()` once the interrupted turn completed, so a run
    // that could not take the message had its turn stopped anyway and the
    // message refused after the fact. Refused here, the turn is not touched
    // and the composer keeps the message, as for any refused steer.
    if (!input.canRedirect()) return { ok: false, error: "turn_rejected" }
    const clientId = readCodevalancheSteerNativeIntentKey({ runId: input.runId, messageId: steer.messageId, message: steer.message }) ?? steer.messageId
    const inDeliveryContext = AsyncLocalStorage.snapshot()
    let settle!: (turnId: string | null) => void
    const started = new Promise<string | null>((resolve) => { settle = resolve })
    const pending = { turnId: steer.turnId, clientId, input: buildCodexSteerInput(steer.message, steer.attachments), started: (turnId: string | null) => {
      if (turnId) inDeliveryContext(() => {
        if (input.signal.aborted) return
        const acceptedEvidence = buildCodevalancheSteerNativeAcceptanceEvidence({ source: "codex_cli", runId: input.runId,
          messageId: steer.messageId, message: steer.message, nativeSessionId: steer.threadId, turnId })
        if (acceptedEvidence) input.emit.evidence({ kind: "artifact", content: acceptedEvidence })
        traceCodevalancheRun(input.traceRunId, "follow_up.delivered", { threadId: steer.threadId, turnId, evidence: "redirect_turn_started" })
        input.emit.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId: input.runId, messageId: steer.messageId, turnId })}\n`)
        steerPickups.noteDelivered({ messageId: steer.messageId, turnId })
      })
      settle(turnId)
    } }
    // Set BEFORE the request: the interrupted turn's completion can arrive ahead of the answer.
    redirect = pending
    try {
      input.assertSourceCurrent()
      await input.send(() => steer.session.request("turn/interrupt", { threadId: steer.threadId, turnId: steer.turnId }, input.steerTimeoutMs, "request"))
      if (!input.checkAuthority()) throw new Error("authority")
    } catch (error) {
      if (redirect === pending) redirect = null
      // Refused (no such active turn) or no longer ours: nothing was stopped, nothing was sent.
      if (error instanceof CodevalancheDesktopCodexCliAppServerProcessError && error.code === "request_failed") return { ok: false, error: "turn_rejected" }
      if (error instanceof Error && error.message === "authority") return { ok: false, error: "run_not_live" }
      return { ok: false, error: "delivery_indeterminate" }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const turnId = await Promise.race([started, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), input.steerTimeoutMs * 4) })])
    clearTimeout(timer)
    if (turnId === undefined) return { ok: false, error: "delivery_indeterminate" }
    return turnId ? { ok: true } : { ok: false, error: "run_not_live" }
  }
  return {
    steerPickups,
    steerAcks,
    emitSteerEcho,
    /** F-12 fallback: a build that never echoes the client id (see the notification owner). */
    emitSteerPickups(observedTurnId: string | null) {
      for (const pickup of steerPickups.noteModelOutput({ turnId: observedTurnId })) emitPickup(pickup)
    },
    /**
     * C1: Codex accepted a steer into this turn and then finished it without
     * sampling again (the message is in the thread's history, unanswered).
     * One more turn on the same thread, in the same app-server session, lets
     * the model answer it -- once per batch: a steer already given a
     * continuation never gets a second. A `turn/steer` still waiting for its
     * answer is awaited first (bounded by its own timeout), because its
     * acceptance can arrive just before this boundary. True when it owns the
     * terminal decision.
     */
    continueForUnansweredSteers(completed: Record<string, unknown>, completedTurnId: string | null, run: {
      readonly blocked: () => boolean
      readonly start: () => void
      readonly settle: (completed: Record<string, unknown>) => void
      readonly fail: (error: Error) => void
    }): boolean {
      if (completed.status !== "completed" || run.blocked() || !steerAcks.mayOwe(completedTurnId)) return false
      void steerAcks.settled().then(() => {
        if (input.live().terminalSettled) return
        const batch = run.blocked() ? [] : steerAcks.takeUnanswered(completedTurnId)
        if (batch.length === 0) return run.settle(completed)
        traceCodevalancheRun(input.traceRunId, "follow_up.continuation_requested", { turnId: completedTurnId, steers: batch.length })
        run.start()
      }).catch(error => run.fail(error instanceof Error ? error : new Error(String(error))))
      return true
    },
    /**
     * Stop and redirect: the interrupted turn's `turn/completed` arrived (its
     * status `interrupted`, or `completed` when it finished first). One
     * `turn/start` on the same thread, in the same app-server session, carries
     * the message. True when it owns the terminal decision.
     */
    continueForRedirect(completed: Record<string, unknown>, completedTurnId: string | null, run: {
      readonly blocked: () => boolean
      readonly start: (turnInput: unknown[], clientId: string, started: (turnId: string) => void, failed: () => void) => void
    }): boolean {
      if (!redirect || redirect.turnId !== completedTurnId) return false
      const pending = redirect
      redirect = null
      if (completed.status === "failed" || run.blocked()) { pending.started(null); return false }
      traceCodevalancheRun(input.traceRunId, "follow_up.redirect_requested", { turnId: completedTurnId, status: String(completed.status ?? "") })
      run.start(pending.input, pending.clientId, (turnId) => pending.started(turnId), () => pending.started(null))
      return true
    },
    async deliver({ message, messageId, attachments, mode }: { readonly message: string; readonly messageId: string
      readonly attachments?: readonly CodevalancheDesktopNativeAttachment[]; readonly mode?: "now" }): Promise<CodexCliFollowUpDelivery> {
      const { session: activeSession, threadId: activeThreadId, turnId: activeTurnId, terminalSettled } = input.live()
      if (!activeSession || !activeThreadId || !activeTurnId || terminalSettled || input.signal.aborted) {
        return { ok: false, error: "run_not_live" }
      }
      if (mode === "now") return redirectNow({ message, messageId, attachments, session: activeSession, threadId: activeThreadId, turnId: activeTurnId })
      const clientUserMessageId = readCodevalancheSteerNativeIntentKey({ runId: input.runId, messageId, message }) ?? messageId
      // The acceptance is recorded once, whether the answer or (C3) a late
      // echo of the client id proves it.
      const recordAccepted = (late: boolean) => {
        const acceptedEvidence = buildCodevalancheSteerNativeAcceptanceEvidence({ source: "codex_cli", runId: input.runId,
          messageId, message, nativeSessionId: activeThreadId, turnId: activeTurnId })
        if (acceptedEvidence) input.emit.evidence({ kind: "artifact", content: acceptedEvidence })
        traceCodevalancheRun(input.traceRunId, "follow_up.delivered", {
          threadId: activeThreadId,
          turnId: activeTurnId,
          ...(late ? { evidence: "late_client_id_echo" } : {}),
        })
        // The native turn ACK precedes the UI marker. Keep its original
        // intent id; exact text lives in Sol1's canonical receipt.
        input.emit.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({
          source: "codex_cli",
          runId: input.runId,
          messageId,
          turnId: activeTurnId,
        })}\n`)
        // F-12: the app-server accepted the message INTO the turn, which is
        // not the same as the model having acted on it. The pickup record is
        // owed until Codex echoes the client id (C2), or -- on a build without
        // that echo -- until an `agentMessage` completes.
        steerPickups.noteDelivered({ messageId, turnId: activeTurnId })
      }
      // Registered BEFORE the request: the echo, the answer and the turn's
      // end can arrive in one read, ahead of this function's continuation.
      const ack = steerAcks.begin({ clientId: clientUserMessageId, messageId, turnId: activeTurnId, text: message })
      // C3: an answer that never comes leaves the delivery indeterminate. If
      // Codex later echoes the client id, the acceptance evidence is still
      // written -- in this delivery's provenance context -- so the existing
      // reconcile path can read the receipt as delivered.
      const markIndeterminate = (): CodexCliFollowUpDelivery => {
        const inDeliveryContext = AsyncLocalStorage.snapshot()
        ack.indeterminate((echoTurnId) => inDeliveryContext(() => {
          if (input.signal.aborted) return
          recordAccepted(true)
          const pickup = steerPickups.noteNativeEcho({ messageId, turnId: echoTurnId })
          if (pickup) emitPickup(pickup)
        }))
        return { ok: false, error: "delivery_indeterminate" }
      }
      let steered: unknown
      try {
        if (!input.canDispatch()) { ack.refuse(); return { ok: false, error: "run_not_live" } }
        input.assertSourceCurrent()
        steered = await input.send(() => activeSession.request("turn/steer", {
          threadId: activeThreadId,
          expectedTurnId: activeTurnId,
          input: buildCodexSteerInput(message, attachments),
          clientUserMessageId,
        }, input.steerTimeoutMs, "request"))
        if (!input.checkAuthority()) { ack.refuse(); return { ok: false, error: "run_not_live" } }
      } catch (error) {
        if (error instanceof CodevalancheDesktopCodexCliAppServerProcessError && error.code === "request_failed") {
          ack.refuse()
          return { ok: false, error: "turn_rejected" }
        }
        return markIndeterminate()
      }
      const steeredTurnId = isRecord(steered) && typeof steered.turnId === "string" ? steered.turnId.trim() : ""
      if (steeredTurnId !== activeTurnId) return markIndeterminate()
      ack.accept()
      recordAccepted(false)
      // C2: the echo can precede this continuation; it is the pickup then.
      const echoTurnId = ack.echoed()
      if (echoTurnId !== undefined) {
        const pickup = steerPickups.noteNativeEcho({ messageId, turnId: echoTurnId })
        if (pickup) emitPickup(pickup)
      }
      return { ok: true }
    },
  }
}
