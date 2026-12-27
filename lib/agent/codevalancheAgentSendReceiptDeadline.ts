/**
 * Send waits for the engine's receipt only so long (28 Nov 2026, Ș3).
 *
 * The receipt is the engine's "I have your message" (the stream's first
 * `send_receipt` frame). Before, an engine that took the request and then said
 * nothing, with the connection still open, left Send on "sending" until the
 * person pressed Stop. Now, past the deadline, the request is let go and the
 * engine is asked, by the send's own admission key, whether it took the
 * message (as Stop does): if it did, the conversation follows that run; if
 * not, the words go back to the composer under the same key, so sending them
 * again cannot start a second run.
 *
 * 45 s: past the engine's own 30 s bound on starting a run, so on a slow
 * machine its answer, or its refusal with a reason, normally arrives first.
 * The question that follows gets 10 s.
 */
import { sendPolicy } from "./codevalancheRunStartPolicy.ts"
import { observePolicy } from "./codevalancheRunStreams.ts"
import { receiptPolicy } from "./codevalancheProtocolReads.ts"

const CODEVALANCHE_AGENT_SEND_RECEIPT_DEADLINE_MS: number = sendPolicy.deadlines.firstReceipt.value
export const CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS = receiptPolicy.deadlines.clientAttempt.value

// Four 10-second server heartbeat intervals leave room for delayed delivery.
const CODEVALANCHE_AGENT_STREAM_IDLE_TIMEOUT_MS = observePolicy.deadlines.idle.value

export function createCodevalancheAgentStreamDeadline(caller?: AbortSignal, receiptMs?: number) {
  const deadline = new AbortController()
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const renew = (ms: number, message: string) => {
    settle()
    if (!signal.aborted) timer = setTimeout(() => deadline.abort(new DOMException(message, "TimeoutError")), ms)
  }
  if (receiptMs !== undefined) renew(receiptMs, "The engine did not confirm the message in time.")
  return {
    signal,
    expired: () => deadline.signal.aborted,
    renewIdle: () => renew(CODEVALANCHE_AGENT_STREAM_IDLE_TIMEOUT_MS, "The run stream stopped responding."),
    settle,
  }
}

export function startCodevalancheAgentSendReceiptDeadline(caller: AbortSignal | undefined, ms = CODEVALANCHE_AGENT_SEND_RECEIPT_DEADLINE_MS) {
  return createCodevalancheAgentStreamDeadline(caller, ms)
}
