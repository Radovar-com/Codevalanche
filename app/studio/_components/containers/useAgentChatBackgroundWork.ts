"use client"

// Moved out of AgentChatContainer.tsx (chat split B, 3 Dec 2026): the
// background-work row (W2-A04) and its one action. Same code; the state hook
// stays at its place in the container's hook order.
import { useState } from "react"
import type { CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import {
  buildCodevalancheStudioBackgroundWorkRow,
  type CodevalancheStudioBackgroundWorkActionKind,
} from "../codevalancheStudioBackgroundWorkActions.ts"
import { buildCodevalancheStudioPreviewStartApproval } from "../../../../lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"
import type { useAgentChatRunObservation } from "./useAgentChatRunObservation.ts"
import { startCodevalancheWorkspaceBrowserPreviewSession } from "./codevalancheWorkspaceBrowserPreviewClient.ts"
import {
  formatCodevalancheStudioFailure,
  readCodevalancheStudioServerReason,
} from "../codevalancheStudioFailureMessage.ts" // Lot G — G1 (UI-14 part 2)

type BackgroundWorkRowInput = Parameters<typeof buildCodevalancheStudioBackgroundWorkRow>[0]

export function useAgentChatBackgroundWorkDismissal() {
  /**
   * W2-A04: the conversation whose background-work row the user answered with
   * "Move to preview". Per conversation, so dismissing one run's notice does not
   * silence another's, and forgotten on the next run because the telemetry it
   * reads is reset with the run.
   */
  const [dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey] = useState<string | null>(null)
  return { dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey }
}

export function createAgentChatBackgroundWork(deps: {
  input: Pick<AgentChatContainerProps, "selectedWorkspace">
  activeConversationKey: string
  dismissedBackgroundWorkKey: string | null
  setDismissedBackgroundWorkKey: (conversationKey: string | null) => void
  readBackgroundWork: () => BackgroundWorkRowInput["backgroundWork"] | undefined
  runActive: boolean
  droppedBackgroundWork: ReturnType<typeof useAgentChatRunObservation>["droppedBackgroundWork"]
  desktopAgentProjectionRunId: string | null | undefined
  desktopAgentActionPresentation: { setError: (message: CodevalancheStudioDisplayMessage | null) => void }
}) {
  const { input, activeConversationKey, dismissedBackgroundWorkKey, setDismissedBackgroundWorkKey, droppedBackgroundWork, desktopAgentActionPresentation } = deps
  /**
   * W2-A04: what the row shows and offers while a command holds the turn.
   * Built from the run's own telemetry, never from a guess about processes.
   */
  const backgroundWorkRow = dismissedBackgroundWorkKey === activeConversationKey
    ? null
    : buildCodevalancheStudioBackgroundWorkRow({
      backgroundWork: deps.readBackgroundWork() ?? null,
      runActive: deps.runActive,
      previewAvailable: Boolean(input.selectedWorkspace.id),
      // #171: only for the run on screen; a newer run of the conversation has its own story.
      droppedWork: droppedBackgroundWork?.conversationKey === activeConversationKey && droppedBackgroundWork.runId === deps.desktopAgentProjectionRunId ? droppedBackgroundWork : null,
    })
  async function handleBackgroundWorkAction(kind: CodevalancheStudioBackgroundWorkActionKind) {
    // 9 Oct 2026: "Move to preview" is the line's only action. Its "Stop the
    // command" was the composer's Stop (handleCancelDesktopAgentRun) under
    // another name, and "Keep waiting" only hid the card that is gone.
    if (kind !== "move_to_preview") return
    const workspaceId = input.selectedWorkspace.id
    try {
      // This click IS the one-time approval the preview start has always
      // required — the same grant the preview panel's own Start button
      // supplies, built by the product's own builder. The server-side default
      // is untouched: without a grant the route still answers 403.
      await startCodevalancheWorkspaceBrowserPreviewSession(
        workspaceId,
        new AbortController().signal,
        buildCodevalancheStudioPreviewStartApproval({ workspaceId }),
      )
      setDismissedBackgroundWorkKey(activeConversationKey)
    } catch (previewError) {
      desktopAgentActionPresentation.setError( // Lot G — G1 (UI-14 part 2)
        formatCodevalancheStudioFailure("studio.runRefusal.previewStartFailed", readCodevalancheStudioServerReason(previewError)),
      )
    }
  }
  return { backgroundWorkRow, handleBackgroundWorkAction }
}
