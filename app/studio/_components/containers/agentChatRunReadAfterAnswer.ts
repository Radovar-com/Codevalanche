import type { CodevalancheAgentStudioRestoreResult } from "../../../../lib/agent/codevalancheAgentStudioClient.ts"

/**
 * Lot G — G3 (TR-13d, trace audit): THE READ AFTER ALLOW, DENY OR AN ANSWER.
 *
 * The container's poll (Lot C — C7) follows a live run from its ledger's
 * cursor. The three answer handlers read the WHOLE run again right after each
 * answer (every event, sanitized and serialized: 14.8 MB at the end of a
 * 2,669-event run). When that poll follows this run, it is asked to read now
 * instead: one read of its own, started after any read already in flight, from
 * its cursor, drawn by its own rules. The whole read stays when no poll follows
 * the run -- `isCodevalancheDesktopAgentRunLiveStatus` leaves a native
 * `waiting_approval` out, so a native card still reads whole -- and when the
 * poll's read could not answer.
 */
export type AgentChatRunPollRead = {
  readonly runId: string
  /** One read by the poll, after any in flight; null when it did not answer. */
  readonly read: () => Promise<CodevalancheAgentStudioRestoreResult | null>
}

export async function readAgentChatRunAfterAnswer(input: {
  readonly runId: string
  readonly poll: AgentChatRunPollRead | null
  readonly readWholeRun: () => Promise<CodevalancheAgentStudioRestoreResult>
  readonly isCurrent?: () => boolean
}): Promise<CodevalancheAgentStudioRestoreResult | null> {
  if (input.isCurrent?.() === false) return null
  if (input.poll && input.poll.runId === input.runId) {
    const read = await input.poll.read().catch(() => null)
    if (input.isCurrent?.() === false) return null
    if (read && read.projection.runId === input.runId && (read.ok || read.quotaCheckpoint)) return read
  }
  try {
    const read = await input.readWholeRun()
    return input.isCurrent?.() === false ? null : read
  } catch (error) {
    if (input.isCurrent?.() === false) return null
    throw error
  }
}
