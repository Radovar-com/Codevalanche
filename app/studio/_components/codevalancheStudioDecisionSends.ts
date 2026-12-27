import { useSyncExternalStore } from "react"

/**
 * A DECISIONS click leaves after a short wait, so "Undo" can take it back
 * (SPEC-DECISIONS §3, Maintainer 14 Nov 2026): the card folds into "✓ <result> · <title>"
 * with Undo while the answer has not left; once it left, Undo goes. An answer
 * nothing waited for any more just goes away (answered elsewhere, expired); any
 * other failure stays as a red line with the real reason, and its card comes back
 * at once: "Try again" needs something to press (25 Dec 2026).
 */

const CODEVALANCHE_STUDIO_DECISION_SEND_DELAY_MS = 5_000
/** How long the folded line stays after the answer left (the card is gone from the source by then). */
export const CODEVALANCHE_STUDIO_DECISION_SENT_LINGER_MS = 6_000

/**
 * `closed`: the request closed before the answer arrived and the person is told why, in their words
 * (n10 U1a 0022: the agent that asked stopped, nothing was approved); the line stays a moment like a
 * sent one, with nothing to retry.
 */
export type DecisionSendResult = { ok: true } | { ok: false; message: string; notNeeded: boolean; unconfirmedRunId?: string } | { ok: false; closed: string }
export type DecisionSend = {
  key: string
  /** The localized words of what was chosen ("Allow once"). */
  result: string
  title: string
  conversationId: string
  denied?: boolean
  phase: "waiting" | "sending" | "sent" | "closed" | "failed" | "unconfirmed"
  error: string | null
}
/** The card is folded into its line. Not after a refusal: the request still waits for an answer. */
export const foldsCodevalancheStudioDecisionCard = (send: DecisionSend): boolean => send.phase !== "failed"
type Timers = { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
const WINDOW_TIMERS: Timers = { set: (run, ms) => setTimeout(run, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) }

export function createCodevalancheStudioDecisionSends(timers: Timers = WINDOW_TIMERS, delayMs = CODEVALANCHE_STUDIO_DECISION_SEND_DELAY_MS) {
  let sends: readonly DecisionSend[] = []
  const handles = new Map<string, unknown>()
  const waiting = new Map<string, () => void>()
  const sending = new Set<Promise<void>>()
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of listeners) listener() }
  const patch = (key: string, change: Partial<DecisionSend> | null) => {
    sends = change === null ? sends.filter(send => send.key !== key) : sends.map(send => send.key === key ? { ...send, ...change } : send)
    emit()
  }
  const linger = (key: string) => handles.set(key, timers.set(() => { handles.delete(key); patch(key, null) }, CODEVALANCHE_STUDIO_DECISION_SENT_LINGER_MS))
  return {
    async flush(): Promise<boolean> {
      do {
        for (const start of [...waiting.values()]) start()
        await Promise.all(sending)
      } while (waiting.size || sending.size)
      return sends.every(send => send.phase === "sent" || send.phase === "closed")
    },
    read: () => sends,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** Fold the card now; `send` leaves after the wait unless undone. */
    schedule(entry: Omit<DecisionSend, "phase" | "error">, send: () => Promise<DecisionSendResult>) {
      if (sends.some(existing => existing.key === entry.key && foldsCodevalancheStudioDecisionCard(existing))) return
      // Answered again from the card a refusal brought back: the new answer takes the red line's place.
      sends = [...sends.filter(existing => existing.key !== entry.key), { ...entry, phase: "waiting", error: null }]
      const deliver = async () => {
        patch(entry.key, { phase: "sending" })
        let result: DecisionSendResult
        try { result = await send() } catch (error) { result = { ok: false, notNeeded: false, message: error instanceof Error ? error.message : String(error) } }
        if (!sends.some(existing => existing.key === entry.key)) return
        if (result.ok) { patch(entry.key, { phase: "sent" }); linger(entry.key) }
        else if ("closed" in result) { patch(entry.key, { phase: "closed", error: result.closed }); linger(entry.key) }
        else if (result.unconfirmedRunId) patch(entry.key, { phase: "unconfirmed", error: result.message })
        else if (result.notNeeded) patch(entry.key, null)
        else patch(entry.key, { phase: "failed", error: result.message })
      }
      const start = (): Promise<void> | undefined => {
        if (waiting.get(entry.key) !== start) return
        waiting.delete(entry.key)
        timers.clear(handles.get(entry.key))
        handles.delete(entry.key)
        // Register completion before notifying subscribers, even on a synchronous failure.
        let finish!: () => void
        const done = new Promise<void>(resolve => { finish = resolve })
        sending.add(done)
        return deliver().finally(() => { sending.delete(done); finish() })
      }
      waiting.set(entry.key, start)
      handles.set(entry.key, timers.set(start, delayMs))
      emit()
    },
    /** Only while the answer has not left. */
    undo(key: string): boolean {
      const send = sends.find(existing => existing.key === key)
      if (!send || send.phase !== "waiting") return false
      waiting.delete(key)
      timers.clear(handles.get(key)); handles.delete(key)
      patch(key, null)
      return true
    },
    dismiss(key: string) {
      const phase = sends.find(existing => existing.key === key)?.phase
      if (phase === "failed" || phase === "unconfirmed") patch(key, null)
    },
  }
}

const shared = createCodevalancheStudioDecisionSends()
export const codevalancheStudioDecisionSends = shared
const EMPTY: readonly DecisionSend[] = []
export function useCodevalancheStudioDecisionSends(): readonly DecisionSend[] {
  return useSyncExternalStore(shared.subscribe, shared.read, () => EMPTY)
}
