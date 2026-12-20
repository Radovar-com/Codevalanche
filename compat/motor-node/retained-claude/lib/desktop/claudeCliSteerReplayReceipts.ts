import type { CodevalancheSteerPickup } from "../../../../../lib/agent/codevalancheAgentHarnessTelemetry.ts"

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

/**
 * The native receipts of steers written to a Claude child that replays user
 * messages (`--replay-user-messages`): which pending steer a replayed user
 * message, or a `user_message_uuid(s)` echo, proves Claude consumed.
 *
 * C4 (owner, 22 Oct 2026): a steer sent with a `uuid` is matched by it -- on
 * its replay, or on the first reply / result of the turn that answered it
 * (`user_message_uuids` names every message merged into one turn). Only a
 * steer without one (or a replay without one) falls back to the older text
 * match, oldest first, which Claude Code's merging of messages can defeat.
 */
export function createClaudeCliSteerReplayReceipts(input: {
  /** The completed-turn count, and the id of the turn now running. */
  readonly turn: () => { readonly count: number; readonly id: string }
  readonly onPickedUp: (pickup: CodevalancheSteerPickup) => void
}) {
  // The first replay is the run's own prompt, never a steer's.
  let initialUserReplayObserved = false
  const pending: Array<{ messageId: string; text: string; uuid: string | null; deliveredTurnId: string | null; turnCount: number }> = []
  const pickUp = (index: number) => {
    const [entry] = pending.splice(index, 1)
    if (!entry) return
    const turn = input.turn()
    input.onPickedUp({
      messageId: entry.messageId, deliveredTurnId: entry.deliveredTurnId, turnId: turn.id,
      sameTurn: entry.turnCount === turn.count && entry.deliveredTurnId !== null && entry.deliveredTurnId === turn.id,
      outputsAfterDelivery: 0, evidenceKind: "native_user_message_replay",
    })
  }
  return {
    noteDelivered(messageId: string, text: string, uuid: string | null) {
      if (pending.some((entry) => entry.messageId === messageId)) return
      const turn = input.turn()
      pending.push({ messageId, text, uuid, deliveredTurnId: turn.id, turnCount: turn.count })
    },
    /** F3 follow-up: a turn the CLI started by itself replays no user message; the next replay is a steer's. */
    noteHarnessTurn() { initialUserReplayObserved = true },
    /** A root `user` frame with `isReplay: true`. */
    observeReplay(event: Record<string, unknown>, message: Record<string, unknown>) {
      const text = typeof message.content === "string" ? message.content
        : Array.isArray(message.content)
          ? message.content.filter((block) => isRecord(block) && block.type === "text").map((block) => String(block.text ?? "")).join("")
          : null
      const byUuid = typeof event.uuid === "string" ? pending.findIndex((entry) => entry.uuid !== null && entry.uuid === event.uuid) : -1
      if (byUuid >= 0) pickUp(byUuid)
      else if (!initialUserReplayObserved) initialUserReplayObserved = true
      else if (text !== null && pending[0]?.text === text) pickUp(0)
    },
    /** A root frame that may name the messages its turn answers (before a result is decided on). */
    observeAnsweredUuids(event: Record<string, unknown>) {
      if (!pending.some((entry) => entry.uuid !== null)) return
      const uuids = new Set<string>()
      if (typeof event.user_message_uuid === "string") uuids.add(event.user_message_uuid)
      if (Array.isArray(event.user_message_uuids)) for (const uuid of event.user_message_uuids) if (typeof uuid === "string") uuids.add(uuid)
      if (uuids.size === 0) return
      for (let index = 0; index < pending.length;) {
        const uuid = pending[index]!.uuid
        if (uuid !== null && uuids.has(uuid)) pickUp(index)
        else index += 1
      }
    },
  }
}
