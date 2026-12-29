import { useLayoutEffect, useRef } from "react"
import { buildStudioLargePasteRecoveryPrompt } from "./containers/studioChatAttachmentModel"
import { readStudioComposerPastedAttachmentText } from "./codevalancheStudioComposerPasteModel"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { createCodevalancheStudioComposerReferenceActions } from "./codevalancheStudioComposerReferenceActions"

type FocusComposerAt = ReturnType<typeof createCodevalancheStudioComposerReferenceActions>["focusComposerAt"]

export function useComposerTextInsertion(input: CodevalancheStudioChatPanelProps, focusComposerAt: FocusComposerAt, disabled: boolean) {
  const reads = useRef(new Map<string, symbol>())
  const subject = input.composerDraftStorageSubject
  const workspaceId = input.selectedWorkspace?.id
  // The textarea can survive navigation, including a round trip to the same draft.
  useLayoutEffect(() => {
    const pending = reads.current
    return () => pending.clear()
  }, [workspaceId, input.conversationId, subject?.tenantId, subject?.userId, disabled, input.isSubmittingPrompt])
  useLayoutEffect(() => {
    for (const id of reads.current.keys()) {
      if (!input.pendingAttachments.some(item => item.localId === id)) reads.current.delete(id)
    }
  }, [input.pendingAttachments])

  function appendText(droppedText: string, localId?: string) {
    const currentPrompt = input.chatInputRef.current?.value ?? input.agentPrompt
    const merged = buildStudioLargePasteRecoveryPrompt(currentPrompt, droppedText)
    input.onChangeAgentPrompt(merged)
    if (localId !== undefined) input.onRemoveAttachment(localId)
    focusComposerAt(merged.length)
  }

  async function showPastedAttachmentInTextField(attachment: CodevalancheStudioChatPanelProps["pendingAttachments"][number]) {
    const { localId } = attachment
    if (disabled || reads.current.has(localId)) return
    const request = Symbol()
    reads.current.set(localId, request)
    const text = await readStudioComposerPastedAttachmentText({ attachment, workspaceId })
    if (reads.current.get(localId) !== request) return
    reads.current.delete(localId)
    if (text === null) return false
    appendText(text, localId)
    return true
  }
  return { appendText, showPastedAttachmentInTextField }
}
