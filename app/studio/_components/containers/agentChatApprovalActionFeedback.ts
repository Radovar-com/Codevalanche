import type { createAgentChatDesktopRunControlActions } from "./agentChatDesktopRunControlActions"
import type { StudioActiveRunRegistry, StudioRunAuthorityFence } from "./useStudioRunController"
import { createCodevalancheStudioMessage, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"

type RunControlActions = ReturnType<typeof createAgentChatDesktopRunControlActions>

type ApprovalFeedbackAuthority = Pick<StudioRunAuthorityFence, "captureModelAuthorityTicket" | "isModelAuthorityTicketCurrent"> & {
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "getServerRunId" | "getController">
  activeConversationKey: string
  runId: string | null
}


/** A missing reply cannot establish whether the decision reached the provider.
 * The normal run observer reconciles it; never resend the decision here. */
export function withAgentChatApprovalActionFeedback(
  actions: RunControlActions,
  setError: (message: CodevalancheStudioDisplayMessage | null) => void,
  authority: ApprovalFeedbackAuthority,
): RunControlActions {
  function protect<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>) {
    return async (...args: Args): Promise<Result | undefined> => {
      // Capture before invoking the action: transport can throw before
      // RunControl reaches its normal post-await publication fence.
      const ticket = authority.captureModelAuthorityTicket()
      const controller = authority.activeStudioRunRegistry.getController(authority.activeConversationKey)
      const runId = authority.runId
      const isOwnerCurrent = () => {
        const currentRunId = authority.activeStudioRunRegistry.getServerRunId(authority.activeConversationKey)
        const currentController = authority.activeStudioRunRegistry.getController(authority.activeConversationKey)
        return authority.isModelAuthorityTicketCurrent(ticket)
          && (!currentRunId || currentRunId === runId)
          && (!currentController || currentController === controller)
      }
      try {
        return await action(...args)
      } catch {
        if (isOwnerCurrent()) setError(createCodevalancheStudioMessage("studio.core.queuedFollowUpStateDeliveryUnknown"))
        return undefined
      }
    }
  }
  return {
    ...actions,
    handleSubmitDesktopAgentUserQuestion: protect(actions.handleSubmitDesktopAgentUserQuestion),
    // n10 V5: an MCP server's form or link is an answer like the others (an unknown delivery is said, never resent).
    handleAnswerDesktopAgentElicitation: protect(actions.handleAnswerDesktopAgentElicitation),
    handleApproveDesktopAgentApproval: protect(actions.handleApproveDesktopAgentApproval),
    handleDenyDesktopAgentApproval: protect(actions.handleDenyDesktopAgentApproval),
  }
}
