import { useRef } from "react"

import type { StudioAction, StudioChatState } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft as StudioChatPromptDraft, StudioChatComposerRunDraft as StudioChatComposerDraft } from "./studioComposerRunDraftStorage.ts"
import { readAgentChatDraftDisplayBody } from "./agentChatRunLifecycleEntries.ts"
import type { StudioAgentRunContext } from "./useStudioRunController.ts"

type SubmittedPromptRunContext = Pick<StudioAgentRunContext, "conversationId" | "conversationKey">
type ComposerDraftPatch = Partial<Omit<StudioChatComposerDraft, "id" | "createdAt">>

export function useAgentChatSubmittedPromptGuard(input: {
  activeConversationKeyRef: { current: string }
  activeStudioRunRegistry: { isActive: (conversationKey: string) => boolean }
  chatInputRef: { current: HTMLTextAreaElement | null }
  composerDraftRef: { current: StudioChatComposerDraft | null }
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  getConversationChatState: (conversationKey: string) => StudioChatState
  onChangeAgentPrompt: (prompt: string) => void
  patchActiveComposerDraft: (patch: ComposerDraftPatch) => void
  patchStoredComposerDraft: (conversationId: string, patch: ComposerDraftPatch) => void
}) {
  const guardsRef = useRef(new Map<string, { draftId: string; prompt: string }>())

  function arm(draft: StudioChatPromptDraft, runContext: SubmittedPromptRunContext) {
    guardsRef.current.set(runContext.conversationKey, {
      draftId: draft.id,
      prompt: readAgentChatDraftDisplayBody(draft),
    })
  }

  function handleChangeAgentPrompt(prompt: string) {
    const conversationKey = input.activeConversationKeyRef.current
    const guard = guardsRef.current.get(conversationKey)
    if (guard && isSubmittedPromptResurrection({
      activeRun: input.activeStudioRunRegistry.isActive(conversationKey),
      submittedPrompt: guard.prompt,
      nextPrompt: prompt,
    })) {
      if (input.chatInputRef.current?.value === prompt) input.chatInputRef.current.value = ""
      input.dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: "" })
      input.patchActiveComposerDraft({ body: "" })
      return
    }
    if (guard && prompt) guardsRef.current.delete(conversationKey)
    input.onChangeAgentPrompt(prompt)
  }

  function finish(
    draft: StudioChatPromptDraft,
    runContext: SubmittedPromptRunContext,
    completed: boolean,
  ) {
    const guard = guardsRef.current.get(runContext.conversationKey)
    if (!guard || guard.draftId !== draft.id) return
    if (!completed) {
      guardsRef.current.delete(runContext.conversationKey)
      return
    }
    const active = input.activeConversationKeyRef.current === runContext.conversationKey
    if (shouldClearSettledSubmittedPrompt({
      submittedPrompt: guard.prompt,
      observedPrompts: [
        input.getConversationChatState(runContext.conversationKey).agentPrompt,
        active ? input.chatInputRef.current?.value : undefined,
        active ? input.composerDraftRef.current?.body : undefined,
      ],
    })) {
      input.dispatchChatActionForConversation(runContext.conversationKey, { type: "chat/setPrompt", prompt: "" })
      if (active) {
        if (input.chatInputRef.current) input.chatInputRef.current.value = ""
        input.patchActiveComposerDraft({ body: "" })
      } else {
        input.patchStoredComposerDraft(runContext.conversationId, { body: "" })
      }
    }
    guardsRef.current.delete(runContext.conversationKey)
  }

  return { arm, finish, handleChangeAgentPrompt, release: (conversationKey: string) => { guardsRef.current.delete(conversationKey) } }
}

export function isSubmittedPromptResurrection(input: {
  activeRun: boolean
  submittedPrompt: string
  nextPrompt: string
}) {
  return input.activeRun && Boolean(input.submittedPrompt) && input.nextPrompt === input.submittedPrompt
}

export function shouldClearSettledSubmittedPrompt(input: {
  submittedPrompt: string
  observedPrompts: Array<string | null | undefined>
}) {
  const observed = input.observedPrompts.filter((value): value is string => typeof value === "string")
  return observed.some((value) => value === input.submittedPrompt) &&
    observed.every((value) => value === "" || value === input.submittedPrompt)
}
