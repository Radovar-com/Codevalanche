import type { FormEvent } from "react"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import type { CodevalancheComposerFastModeSubmission } from "./codevalancheComposerFastModeBinding.ts"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheVoiceModeSendContext } from "./useCodevalancheVoiceMode"

type CoordinatorVoicePanel = Pick<CodevalancheStudioChatPanelProps, "selectedWorkspace" | "conversationId" | "isRunningAgent" | "pendingAttachments" | "composerReferences" | "readOnlyReason" | "onRunAgentLoop">

/**
 * Spoken follow-ups in a project are independent of Send. In particular a
 * file-only draft must never ride along, even if the run has just ended.
 * `null`: this message goes through the composer, like typing.
 */
export function useCodevalancheCoordinatorVoiceSend(panel: CoordinatorVoicePanel) {
  const project = useCodevalancheStudioCoordinator()
  return (body: string, draft: string, fastMode: () => CodevalancheComposerFastModeSubmission | null, context?: CodevalancheVoiceModeSendContext): Promise<"accepted" | "busy" | "refused"> | null => {
    if (!project || panel.selectedWorkspace?.id !== project.workspaceId || panel.conversationId !== project.conversationId
      || !(panel.isRunningAgent || draft || panel.pendingAttachments.length || panel.composerReferences.length)) return null
    if (panel.readOnlyReason) return Promise.resolve("refused")
    return Promise.resolve(panel.onRunAgentLoop({ preventDefault() {} } as FormEvent<HTMLFormElement>, fastMode(), {
      voice: true, capturedAt: context?.capturedAt, onRouted: context?.onRouted, onKeptInChat: context?.onKeptInChat, playbackPlace: context?.playbackPlace,
      coordinatorVoice: { workspaceId: project.workspaceId, conversationId: project.conversationId, body },
    })).then(outcome => outcome ?? "refused")
  }
}
