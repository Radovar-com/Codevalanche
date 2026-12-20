import type { CodevalancheTranslator } from "@/lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "@/lib/localization/codevalancheRunStatusCopy"
import type { CodevalancheStudioConversationReadModelTurn } from "./containers/codevalancheStudioConversationProjection"
import { projectCodevalancheStudioPeerMessagePresentation } from "./codevalancheStudioPeerMessagePresentation"

export type CodevalancheStudioCopyableAnswer = {
  /** The id the transcript's own Copy button reports for this message. */
  readonly id: string
  /** The words that button copies: nothing hidden, no raw events, no wider transcript. */
  readonly text: string
}

/**
 * QSV-04 `/copy`. The last assistant answer whose own Copy button the transcript shows, with the
 * words that button copies. The rules are the transcript row's (codevalancheStudioChatTranscriptRow.tsx):
 * a message still being written has no button; a piece of an answer that steered messages split has
 * one only on its last piece, once its run ended, and that button copies the whole answer; a persisted
 * coordination delivery copies its body without the stored header. A live answer is skipped, not
 * waited for: the answer before it is still the last finished one.
 *
 * Null when there is no such answer, which is the command's own "nothing to copy" state.
 */
export function resolveCodevalancheStudioCopyableAnswer(
  turns: readonly CodevalancheStudioConversationReadModelTurn[],
  translator?: CodevalancheTranslator | null,
): CodevalancheStudioCopyableAnswer | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!
    if (turn.role !== "assistant") continue
    const segment = turn.steerSegment ?? null
    const lastPiece = !segment || segment.index === segment.count - 1
    if (segment && (!lastPiece || segment.runLive)) continue
    const wholeAnswer = segment && lastPiece ? localizeCodevalancheRunStatusBody(segment.answerBody, translator) : null
    let id: string
    let text: string
    if (turn.serverEntry) {
      const body = segment ? turn.body : turn.serverEntry.body
      id = segment ? turn.id : turn.serverEntry.id
      text = wholeAnswer ?? projectCodevalancheStudioPeerMessagePresentation(turn.serverEntry.id, body)?.body
        ?? localizeCodevalancheRunStatusBody(body, translator)
    } else if (turn.localEntry) {
      const status = turn.localEntry.status
      const streaming = segment ? segment.open : status === "thinking" || status === "responding" || status === "running_tool"
      if (streaming) continue
      id = segment ? turn.id : turn.localEntry.id
      text = wholeAnswer ?? localizeCodevalancheRunStatusBody(segment ? turn.body : turn.localEntry.body, translator)
    } else continue
    if (!text.trim()) continue
    return { id, text }
  }
  return null
}
