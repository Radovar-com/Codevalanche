import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import { readCodevalancheUserQuestionPrompt } from "../codevalancheUserQuestionPrompt.ts"
import type { RunAgentChatDesktopProtocolLifecycleInput } from "./agentChatDesktopProtocolRunLifecycle.ts"
import { readAgentChatDesktopRunServerAnswerBody } from "./agentChatDesktopRunReattachment.ts"
import { readCodevalancheDesktopAssistantDeltaFromEvent } from "./agentChatRunEventHandlers.ts"
import { agentChatRunEntrySelection } from "./agentChatRunSelectionPresentation.ts"

/** One transcript per submitted turn, from the first live delta through replay. */
export function createAgentChatDesktopRunTranscript(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "runContext" | "workspaceName" | "handleStreamEvent"
    | "dispatchChatActionForConversation" | "checkpointLocalChatEntries" | "notifyRunNeedsInput">,
  draft: RunAgentChatDesktopProtocolLifecycleInput["draft"],
  assistantEntryId: string,
) {
  const { conversationKey, conversationId } = input.runContext
  const extraLocalEntryIds: string[] = []
  let streamedBody = ""
  let preview = ""
  let cursorSeq = 0

  function append(event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) {
    // The reducer includes the paragraph break between assistant items.
    const delta = input.handleStreamEvent(conversationKey, assistantEntryId, event, skipApprovalWaitingLabel)
    if (delta?.text) streamedBody += delta.text
  }

  function replacePreview(text: string) {
    preview = text
    input.dispatchChatActionForConversation(conversationKey, {
      type: "chat/replaceLocalEntryBody", entryId: assistantEntryId, text,
    })
  }

  function showPreview(projection: CodevalancheAgentStudioProjection) {
    if (projection.status !== "running" || streamedBody) return
    const text = readAgentChatDesktopRunServerAnswerBody(projection)
    if (text && text !== preview) replacePreview(text)
  }

  function replay(runId: string, events: readonly CodevalancheAgentEvent[], canPublish: () => boolean) {
    if (!canPublish()) return
    const unseen = events.filter(event => event.runId === runId && Number.isSafeInteger(event.seq) && event.seq > cursorSeq)
      .sort((left, right) => left.seq - right.seq)
    for (const event of unseen) {
      if (!canPublish()) return
      if (event.seq <= cursorSeq) continue
      // Replace the snapshot only once the first durable text actually arrives.
      if (preview && !streamedBody && readCodevalancheDesktopAssistantDeltaFromEvent(event)?.text) replacePreview("")
      append(event)
      cursorSeq = event.seq
    }
  }

  function publishQuestion(
    runId: string,
    question: NonNullable<CodevalancheAgentStudioProjection["pendingUserQuestion"]>,
    onCheckpointed?: () => void,
  ) {
    const id = `${assistantEntryId}:question:${question.requestId}`
    if (extraLocalEntryIds.includes(id)) return
    const entry: StudioChatRunLocalEntry = {
      id, role: "assistant", title: studioT("studio.runCard.question.title"),
      body: question.questions.map(item => readCodevalancheUserQuestionPrompt(item)).join("\n\n"),
      createdAt: question.requestedAt, ...agentChatRunEntrySelection(draft), runId,
      status: "awaiting_approval", statusLabel: studioT("studio.core.runningQuestionPending"),
    }
    extraLocalEntryIds.push(id)
    input.dispatchChatActionForConversation(conversationKey, { type: "chat/addLocalEntries", entries: [entry] })
    input.checkpointLocalChatEntries([entry])
    onCheckpointed?.()
    input.notifyRunNeedsInput?.({ conversationId, workspaceName: input.workspaceName, runId, requestId: question.requestId })
  }

  return {
    append, replay, showPreview, publishQuestion, extraLocalEntryIds,
    get streamedBody() { return streamedBody },
    get shownBody() { return streamedBody || preview },
    get cursorSeq() { return cursorSeq },
    advanceCursor(seq: number) { if (seq > cursorSeq) cursorSeq = seq },
  }
}
