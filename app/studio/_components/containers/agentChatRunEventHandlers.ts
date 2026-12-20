import { normalizeCodevalancheChatEvent, type CodevalancheChatEvent } from "../../../../lib/agent/codevalancheChatEvent.ts"
import { createCodevalancheChatState } from "../../../../lib/agent/codevalancheChatState.ts"
import { projectCodevalancheChatLiveSnapshot } from "../../../../lib/agent/codevalancheChatProjection.ts"
import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import { createAgentChatHarnessTelemetry, reduceCodevalancheChatLiveEvent, type AgentChatHarnessTelemetry, type CodevalancheChatLiveInput } from "../../../../lib/agent/codevalancheChatLiveState.ts"
import { resolveCodevalancheDesktopStudioWorkspaceRoot, type CodevalancheDesktopStudioWorkspaceDescriptor } from "../../../../lib/desktop/codevalancheDesktopStudioWorkspace.ts"
import type { StudioAction } from "../../_state/studioReducer.ts"
import type { acceptCodevalancheAgentRunStepsLiveEvent } from "../codevalancheAgentRunStepsStore.ts"
export * from "../../../../lib/agent/codevalancheChatLiveState.ts"

/** Compatibility delivery adapter: normalization, common reduction/projection, then UI dispatch. */
export function applyAgentChatDesktopProtocolStreamEvent(input: CodevalancheChatLiveInput & {
  event: CodevalancheAgentEvent
  normalizedEvent?: CodevalancheChatEvent
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}) {
  const normalized = input.normalizedEvent ?? normalizeCodevalancheChatEvent(input.event, { readHistoricalEvidence: false })
  const owner = createCodevalancheChatState({ live: { input, reduce: reduceCodevalancheChatLiveEvent } })
  owner.accept(normalized)
  const projection = projectCodevalancheChatLiveSnapshot(owner.snapshot())!
  for (const action of projection.actions) input.dispatchChatActionForConversation(input.conversationKey, action)
  return projection.delta
}

type StreamPresentationPorts = Pick<CodevalancheChatLiveInput, "getConversationChatState"> & {
  workspace: CodevalancheDesktopStudioWorkspaceDescriptor
  harnessTelemetryByConversationRef: { current: Map<string, AgentChatHarnessTelemetry> }
  observeAttachmentHistoryEvent: (conversationKey: string, event: CodevalancheAgentEvent) => Promise<void> | undefined
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  isCurrent?: () => boolean
  sessionScope?: string | null
  onSteerReceiptsChanged?: (conversationKey: string) => void
  acceptRunSteps: typeof acceptCodevalancheAgentRunStepsLiveEvent
}

export function requireAgentChatConversationHarnessTelemetry(
  byConversation: Map<string, AgentChatHarnessTelemetry>,
  conversationKey: string,
): AgentChatHarnessTelemetry {
  let telemetry = byConversation.get(conversationKey)
  if (!telemetry) {
    telemetry = createAgentChatHarnessTelemetry()
    byConversation.set(conversationKey, telemetry)
  }
  return telemetry
}

/** Present the same native event for owned and watched runs, in conversation order. */
export function createAgentChatDesktopProtocolStreamPresentation({
  workspace, harnessTelemetryByConversationRef, observeAttachmentHistoryEvent, getConversationChatState,
  dispatchChatActionForConversation, isCurrent, sessionScope, onSteerReceiptsChanged, acceptRunSteps,
}: StreamPresentationPorts) {
  return (conversationKey: string, assistantEntryId: string, event: CodevalancheAgentEvent, skipApprovalWaitingLabel?: true) => {
    if (isCurrent && !isCurrent()) return null
    void observeAttachmentHistoryEvent(conversationKey, event)
    const telemetry = requireAgentChatConversationHarnessTelemetry(harnessTelemetryByConversationRef.current, conversationKey)
    const normalizedEvent = normalizeCodevalancheChatEvent(event)
    let receiptsChanged = false
    // Keep native refusal and progress evidence across unrelated frames in the same conversation.
    const projected = applyAgentChatDesktopProtocolStreamEvent({
      conversationKey, assistantEntryId, event, normalizedEvent, skipApprovalWaitingLabel,
      telemetry, getConversationChatState, dispatchChatActionForConversation,
      onSteerReceiptsChanged: () => { receiptsChanged = true },
    })
    if (receiptsChanged) onSteerReceiptsChanged?.(conversationKey)
    // The steps store folds the same normalized event for its own subscribers.
    const ownWorkspace = conversationKey.startsWith(`${workspace.id}:`)
    acceptRunSteps({
      stateSource: "engine",
      conversationKey,
      event: normalizedEvent,
      workspaceId: ownWorkspace ? workspace.id : null,
      workspaceRoot: ownWorkspace ? resolveCodevalancheDesktopStudioWorkspaceRoot(workspace) : null,
      ...(sessionScope ? { sessionScope } : {}),
    })
    return projected
  }
}
