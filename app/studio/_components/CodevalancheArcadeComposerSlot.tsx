"use client"

import type { ComponentProps } from "react"
import { ArcadeAgentSlot, ArcadeChatBinding } from "./CodevalancheArcadeSlot"
import type { CodevalancheStudioChatComposerView } from "./CodevalancheStudioChatComposerView"
import { resolveCodevalancheStudioPanelNoModelNotice } from "./codevalancheStudioComposerNoModelNotice"

type ArcadeComposer = ComponentProps<typeof CodevalancheStudioChatComposerView>

/** What Arcade may read from this chat, and the one way it may ask the agent for a game. */
export function CodevalancheArcadeComposerSlot({ enabled, input, form, submitActions, projectContext, busy }: {
  enabled: boolean
  input: ArcadeComposer["input"]
  form: ArcadeComposer["composerFormRef"]
  submitActions: ArcadeComposer["submitActions"]
  projectContext: ArcadeComposer["projectContextOwner"]
  /** The composer holds something of the person's, or cannot send right now. */
  busy: boolean
}) {
  if (!input.arcadeCurrent || !enabled) return null
  const generateGame = input.onRunAgentLoop.generateGame
  const free = !busy && !!input.selectedWorkspace && !input.isRunningAgent && !input.isSubmittingPrompt && !input.agentPrompt &&
    !input.composerReferences.length && !input.pendingAttachments.length && !input.queuedPrompts.length && !input.activeGoal &&
    !input.composerHasAnnotationNotes && !input.recoveryContinuePending &&
    !projectContext.pendingFolderPath && !projectContext.additionalFolderPaths.length
  // A conversation just opened still reads its model and permissions. Until then
  // it cannot send, so Arcade waits instead of pressing Send into a refusal.
  // With no AI connected there is nothing to wait for: the request says so at once.
  const settled = !!submitActions.canSubmitComposerPrompt?.("game") || resolveCodevalancheStudioPanelNoModelNotice(input) !== null
  return <ArcadeChatBinding.Provider value={() => ({
    input, form,
    generate: generateGame && free && settled
      ? request => !submitActions.canSubmitComposerPrompt?.(request.prompt) || input.isRecoveryContinuePendingNow?.() ? Promise.resolve("busy")
        : generateGame(request, submitActions.buildFastModeSubmission(), projectContext.composerExecutionContext)
      : undefined,
  })}><ArcadeAgentSlot /></ArcadeChatBinding.Provider>
}
