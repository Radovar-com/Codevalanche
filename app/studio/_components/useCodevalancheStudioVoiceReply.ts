import { useRef } from "react"
import { sameVoiceOrigin } from "../../../lib/codevalanche/voice/codevalancheVoiceInterruption.ts"
import type { projectCodevalancheStudioConversationReadModel } from "./containers/codevalancheStudioConversationProjection"
import { splitCodevalancheVoiceSpokenParts } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"

type Turn = ReturnType<typeof projectCodevalancheStudioConversationReadModel>["turns"][number]
type Reply = import("./codevalancheVoiceModeContract.ts").CodevalancheVoiceModeReply
export type CodevalancheStudioVoiceReplyRef = {
  current: Reply | null
  revision: number
  readReply(replyId: string): Reply | null
}

/** The speaking queue and the rendered article share this identity across desktop transcript hydration. */
export function readCodevalancheStudioVoiceReplyId(turn: Turn): string | null {
  const local = turn.localEntry?.role === "assistant" ? turn.localEntry : null
  const server = turn.serverEntry?.kind === "agent" ? turn.serverEntry : null
  const entry = local ?? server
  if (!entry) return null
  const runId = (turn.runId || local?.runId || server?.relatedId || "").trim()
  // Only the main desktop answer has this producer-defined representation
  // handoff. Extra messages and unbound replies retain their own message id.
  const desktopAnswer = local ? /^desktop-(?:assistant|kept-assistant|stopped-assistant)-/u.test(local.id)
    : server?.id.replace(/^message:/u, "") === `desktop-run-assistant:${runId}`
  return runId && desktopAnswer ? `run:${runId}:assistant` : entry.id
}

function readTurnParts(turns: readonly Turn[], index: number): Reply[] {
  const turn = turns[index]!
  const replyId = readCodevalancheStudioVoiceReplyId(turn)
  if (!replyId) return []
  const local = turn.localEntry?.role === "assistant" ? turn.localEntry : null
  const segment = turn.steerSegment
  const text = String((segment ? turn.body : (local ?? turn.serverEntry)?.body) || "").trim()
  if (!text) return []
  const streaming = local && ["thinking", "responding", "running_tool", "awaiting_approval"].includes(local.status ?? "")
  const earlier: string[] = []
  // A settled desktop entry can contain only its final item. The read model
  // keeps the public words before each acknowledged steer as separate turns.
  // They reserve the same spoken-part numbers before and after hydration.
  if (segment) {
    for (let i = index - 1; i >= 0 && earlier.length < segment.index; i--) {
      const previous = turns[i]!
      if (previous.steerSegment && readCodevalancheStudioVoiceReplyId(previous) === replyId) earlier.push(previous.body)
    }
    earlier.reverse()
  }
  const parts = readCodevalancheStudioVoiceReplyParts({ replyId, text, complete: !streaming }, earlier)
  // Older parts retain their own origin, even across transcript hydration.
  const current = earlier.length ? parts.slice(-splitCodevalancheVoiceSpokenParts(text, !streaming).length) : parts
  const runId = (turn.runId || local?.runId || turn.serverEntry?.relatedId || "").trim()
  if (!runId || replyId !== `run:${runId}:assistant` || local?.status === "awaiting_approval"
    || local?.status === "error" || local?.errorMessage || local?.assistantTechnicalStatus === "failed") return current
  const answer = { runId, beforeSteer: segment?.beforeSteer?.id, takenSteerIds: segment?.takenSteerIds }
  return current.map(part => ({ ...part, answer }))
}

/** A generated spoken part keeps the rendered answer's identity before its suffix. */
export function readCodevalancheStudioVoiceReplyAddress(replyId: string) {
  const suffix = /#voice-([1-9]\d*)$/u.exec(replyId)
  const part = suffix ? Number(suffix[1]) : 1
  return suffix && Number.isSafeInteger(part) && part > 1
    ? { answerId: replyId.slice(0, suffix.index), part }
    : { answerId: replyId, part: 1 }
}

/**
 * The parts of an answer voice mode says one after another
 * (`splitCodevalancheVoiceSpokenParts`): what the agent says before it starts
 * working, then the result. To the voice loop each is a reply of its own, so
 * the first keeps the answer's id and a later one adds its place to it.
 */
export function readCodevalancheStudioVoiceReplyParts(reply: Reply, earlierSegments: readonly string[] = []): Reply[] {
  const current = splitCodevalancheVoiceSpokenParts(reply.text, reply.complete)
  const parts = earlierSegments.length
    ? earlierSegments.flatMap(text => splitCodevalancheVoiceSpokenParts(text, true)).concat(current)
    : current
  return parts.map((part, index) => ({
    replyId: index === 0 ? reply.replyId : `${reply.replyId}#voice-${index + 1}`, text: part.text, complete: part.complete,
  }))
}

export function useCodevalancheStudioVoiceReply(
  visibleConversationTurns: ReturnType<typeof projectCodevalancheStudioConversationReadModel>["turns"],
) {
  const turnsRef = useRef(visibleConversationTurns)
  const holder = useRef<CodevalancheStudioVoiceReplyRef>({
    current: null, revision: 0,
    readReply(replyId) {
      const { answerId } = readCodevalancheStudioVoiceReplyAddress(replyId)
      for (let index = turnsRef.current.length - 1; index >= 0; index--) {
        if (readCodevalancheStudioVoiceReplyId(turnsRef.current[index]!) === answerId) {
          const match = readTurnParts(turnsRef.current, index).find(part => part.replyId === replyId)
          if (match) return match
        }
      }
      return null
    },
  })
  const ref = holder.current
  if (turnsRef.current !== visibleConversationTurns) {
    turnsRef.current = visibleConversationTurns
    ref.revision++
  }
  let newest: Reply | null = null
  for (let index = visibleConversationTurns.length - 1; index >= 0; index--) {
    const turn = visibleConversationTurns[index]!
    if (turn.localEntry?.role === "assistant" || turn.serverEntry?.kind === "agent") {
      // The newest thing to say: the answer's last spoken part.
      newest = readTurnParts(visibleConversationTurns, index).at(-1) ?? null
      break
    }
  }
  if (!newest) ref.current = null
  else if (ref.current?.replyId !== newest.replyId || ref.current.text !== newest.text || ref.current.complete !== newest.complete
    || !sameVoiceOrigin(ref.current.answer, newest.answer)) ref.current = newest
  return ref
}
