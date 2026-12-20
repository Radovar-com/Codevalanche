import { decodeCodevalancheAgentChatOutputLine, type CodevalancheAgentChatStreamOutput } from "../../../../lib/agent/codevalancheAgentChatStreamEvent.ts"
import { buildCodevalancheStudioSteerMessageId } from "./codevalancheStudioSteerSegments.ts"

/**
 * Item 2 (review 3, 8 Oct 2026): WHERE in a streamed answer a steered message
 * begins to count. Not where its bytes reached the harness -- a message
 * written while the model is mid-sampling is read only by its NEXT request --
 * but where the harness says the model took it in:
 *
 *  - Codex echoes the steer as a `userMessage` item, carrying the `clientId`
 *    the Studio sent with `turn/steer`, when the next sampling includes it.
 *  - Claude Code replays the user message when it folds it into its next
 *    request (`harness_steer_picked_up`, evidence `native_user_message_replay`).
 *
 * After that signal, the first text of a NEW item is the first text written
 * with the message in view; the item already in progress stays above it.
 *
 * Only a harness with no read signal -- a Claude Code too old to replay user
 * messages -- falls back to the delivery record: the first new item after the
 * delivery becomes the candidate, and its own pickup record (counted from model
 * output) confirms it. Codex's output-counted pickup is never used: its echo is
 * the better witness, and arrives first.
 */
export type AgentChatSteerStreamState = {
  /** The item the last delta came from, and whether text was written (the item seam). */
  itemId: string | null
  hasText: boolean
  /** Steers the model has read whose following words have not started yet. */
  pendingSteerIds?: string[]
  /** The item in progress when the first pending steer was read; null before any text. */
  steerArmedItemId?: string | null
  /** Steers already marked on this answer, so every signal marks once. */
  markedSteerIds?: string[]
  /** Delivered steers no read signal has named yet, with the fallback's candidate offset. */
  deliveredSteers?: Array<{ id: string; itemAtDelivery: string | null; candidateAt: number | null }>
  /** Codex echo items already counted (an item is echoed as started and as completed). */
  echoedItemIds?: string[]
  /** Characters this stream has appended to the answer. */
  streamedLength?: number
}

export type AgentChatSteerSignal =
  | { kind: "delivered"; steerMessageId: string }
  /** `steerMessageId` null: a Codex echo without a client id names the oldest delivered steer. */
  | { kind: "read"; steerMessageId: string | null; echoItemId: string | null }
  | { kind: "fallback"; steerMessageId: string }

/** What a stdout line of the run says about a steered message, if anything. */
export function readAgentChatSteerSignal(line: string, runId: string): AgentChatSteerSignal | null {
  return readAgentChatSteerSignalFromOutput(decodeCodevalancheAgentChatOutputLine(line), runId)
}

/** The same steer decision from the live row's already decoded output facts. */
export function readAgentChatSteerSignalFromOutput(output: CodevalancheAgentChatStreamOutput | null, runId: string): AgentChatSteerSignal | null {
  const observation = output?.steer
  if (!observation) return null
  // Agent D (5 Dec 2026, T03): a record about another run (a late delivery or
  // pickup of the previous turn) says nothing about where THIS answer is cut.
  if (observation.kind !== "echo" && runId && observation.record.runId !== runId) return null
  if (observation.kind === "delivered") {
    const record = observation.record
    const id = buildCodevalancheStudioSteerMessageId(record.runId, record.messageId)
    return id ? { kind: "delivered", steerMessageId: id } : null
  }
  if (observation.kind === "picked_up") {
    const record = observation.record
    const id = buildCodevalancheStudioSteerMessageId(record.runId, record.messageId)
    if (!id) return null
    if (record.evidence.kind === "native_user_message_replay") return { kind: "read", steerMessageId: id, echoItemId: null }
    return record.source === "claude_cli" ? { kind: "fallback", steerMessageId: id } : null
  }
  return {
    kind: "read",
    steerMessageId: observation.clientId ? buildCodevalancheStudioSteerMessageId(runId, observation.clientId) : null,
    echoItemId: observation.itemId,
  }
}

function arm(state: AgentChatSteerStreamState, steerMessageId: string): void {
  const pending = state.pendingSteerIds ??= []
  if (pending.length === 0) state.steerArmedItemId = state.hasText ? state.itemId : null
  pending.push(steerMessageId)
}

/**
 * Folds one steer signal into the stream state. Returns the mark to write now
 * when a fallback pickup confirms a boundary the stream already passed, as a
 * (negative) offset from the answer's current end; otherwise null.
 */
export function acceptAgentChatSteerSignal(
  state: AgentChatSteerStreamState,
  signal: AgentChatSteerSignal,
): { steerMessageIds: string[]; skip: number } | null {
  const marked = state.markedSteerIds ??= []
  const pending = state.pendingSteerIds ??= []
  const delivered = state.deliveredSteers ??= []
  const settled = (id: string) => marked.includes(id) || pending.includes(id)
  const forget = (id: string) => {
    const index = delivered.findIndex((steer) => steer.id === id)
    return index >= 0 ? delivered.splice(index, 1)[0]! : null
  }
  if (signal.kind === "delivered") {
    if (!settled(signal.steerMessageId) && !delivered.some((steer) => steer.id === signal.steerMessageId)) {
      delivered.push({ id: signal.steerMessageId, itemAtDelivery: state.hasText ? state.itemId : null, candidateAt: null })
    }
    return null
  }
  if (signal.kind === "read") {
    if (signal.echoItemId) {
      const echoed = state.echoedItemIds ??= []
      if (echoed.includes(signal.echoItemId)) return null
      echoed.push(signal.echoItemId)
    }
    // An echo without a client id: the turn's own prompt is echoed before any
    // steer was delivered, so it names nothing; a later one is the oldest
    // delivered steer not yet read.
    const id = signal.steerMessageId ?? delivered.find((steer) => !settled(steer.id))?.id ?? null
    if (!id || settled(id)) return null
    forget(id)
    arm(state, id)
    return null
  }
  if (settled(signal.steerMessageId)) return null
  const steer = forget(signal.steerMessageId)
  if (steer && steer.candidateAt !== null) {
    marked.push(signal.steerMessageId)
    return { steerMessageIds: [signal.steerMessageId], skip: steer.candidateAt - (state.streamedLength ?? 0) }
  }
  arm(state, signal.steerMessageId)
  return null
}

/**
 * Called for each delta AFTER its item seam was applied (`skip` is the break
 * the seam put in front of it) and BEFORE its text is counted. Returns the
 * steers this delta goes under: a delta of another item than the one in
 * progress when they were read (any delta, when the emitter names no items).
 * Also records the fallback candidate of each delivered, unread steer.
 */
export function takeAgentChatSteerBoundary(
  state: AgentChatSteerStreamState,
  deltaItemId: string | null,
  skip: number,
): string[] {
  const at = (state.streamedLength ?? 0) + skip
  for (const steer of state.deliveredSteers ?? []) {
    if (steer.candidateAt !== null) continue
    if (deltaItemId === null || steer.itemAtDelivery === null || deltaItemId !== steer.itemAtDelivery) steer.candidateAt = at
  }
  const pending = state.pendingSteerIds
  if (!pending?.length) return []
  const armed = state.steerArmedItemId ?? null
  if (deltaItemId !== null && armed !== null && deltaItemId === armed) return []
  const taken = [...pending]
  pending.length = 0
  ;(state.markedSteerIds ??= []).push(...taken)
  return taken
}
