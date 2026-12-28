"use client"

import { readCreatedConversation } from "../../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { withoutCodevalancheStudioProjectFolders } from "../codevalancheStudioOwnFolderContext.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { resolveCodevalancheDesktopStudioWorkspaceRoot } from "@/lib/desktop/codevalancheDesktopStudioWorkspace"
import { buildCodevalancheWorkspaceRevisionToken } from "@/lib/codevalanche/workspace/workspaceRevision.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { CodevalancheAgentHandoff } from "../CodevalancheAgentHandoff"
import { agentHandoffExcludedConnectionIds } from "../agentHandoff"
import type { AgentChatContainerProps } from "./agentChatContainerProps.ts"
import { readStoredAppNativePermissionPreference, readStoredWorkspaceNativePermissionPreference, resolveWorkspaceNativePermissionPreference, buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import { createAgentHandoffStudioActions, readAgentHandoffTargetPermission } from "./agentHandoffStudioActions"
import { buildAgentChatRunChoiceSelection } from "./agentChatNativeDefaultSelection.ts"
import { buildStudioChatComposerRunDraft } from "./studioComposerRunDraftModel.ts"
import { writeStoredComposerRunDraftState } from "./studioComposerDraftStorage.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel"
import { buildStudioConversationHref } from "./agentChatContainerHelpers"
import type { AgentChatRunActivity } from "./agentChatRunActivity.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"


/**
 * Moved out of AgentChatContainer (3 Dec 2026, chat split C): the handoff
 * actions and the header's handoff control. No React hook inside; it is
 * called at the same place in the container's render as the code it replaces.
 */
export function useAgentChatHandoffControl(ports: {
  input: AgentChatContainerProps
  chat: StudioChatState
  activeConversationKey: string
  activeConversationKeyRef: { current: string }
  hasCurrentModelAuthority: () => boolean
  agentChatRunActivity: AgentChatRunActivity
  activeStudioRunRegistry: { isActive: (conversationKey: string) => boolean }
  admissionCancelLatchRef: { current: { hasPendingInitialStart: (conversationKey: string) => boolean } }
  readPendingHandoffRunId: () => unknown
  accountAdjustedChatModelOptions: readonly CodevalancheChatModelOption[]
  selectedChatModel: CodevalancheChatModelOption | null
  router: { push: (href: string) => void; refresh: () => void }
  workspaceRevisionRef: { current: string }
  nativeDiscovery: ReturnType<typeof import("./useAgentChatNativePermissionState").useAgentChatNativePermissionDiscovery>
  nativePermissionEntryPoint: Parameters<typeof resolveWorkspaceNativePermissionPreference>[0]["entryPoint"]
  handleSelectChatModelId: (id: string) => unknown
  patchActiveComposerDraft: ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>["patchActiveComposerDraft"]
  submitDraftAfterPermission: ReturnType<typeof import("./agentChatSubmitAdmissionActions").createAgentChatSubmitAdmissionActions>["submitDraftAfterPermission"]
  coordinatorSurface: unknown
  modelAuthorityEpoch: string
  chatInputRef: { current: HTMLTextAreaElement | null }
  getConversationChatState: (conversationKey: string) => StudioChatState
  handleStopAgentRun: () => Promise<unknown>
}) {
  const { input, chat, activeConversationKey, activeConversationKeyRef, hasCurrentModelAuthority, agentChatRunActivity, activeStudioRunRegistry,
    admissionCancelLatchRef, readPendingHandoffRunId, accountAdjustedChatModelOptions, selectedChatModel, router, workspaceRevisionRef,
    nativeDiscovery, nativePermissionEntryPoint, handleSelectChatModelId, patchActiveComposerDraft, submitDraftAfterPermission,
    coordinatorSurface, modelAuthorityEpoch, chatInputRef, getConversationChatState, handleStopAgentRun } = ports
  const handoffActions = createAgentHandoffStudioActions({
    isCurrent: () => activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority(),
    readActivity: () => agentChatRunActivity,
    isRequestActive: () => activeStudioRunRegistry.isActive(activeConversationKey),
    hasPendingInitialStart: () => admissionCancelLatchRef.current.hasPendingInitialStart(activeConversationKey) || !!readPendingHandoffRunId(),
    conversationId: input.conversationId,
    sourceLabel: () => (accountAdjustedChatModelOptions.find(option => option.id === (chat.pendingPrompt?.modelId ?? chat.localEntries.at(-1)?.modelId)) ?? selectedChatModel)?.label ?? "",
    sourceDriver: () => (accountAdjustedChatModelOptions.find(option => option.id === (chat.pendingPrompt?.modelId ?? chat.localEntries.at(-1)?.modelId)) ?? selectedChatModel)?.modelChoice?.driverId ?? null,
    // "Continue in a new thread" (owner, 8 Nov 2026): a new conversation in this project opens with the
    // reviewed handoff in its message box and the chosen model selected; the person sends it.
    openInNewThread: async ({ body, target, executionContext }) => {
      // Titled by the handoff's own first line ("Handoff: A → B", in the person's language) until the agent names it.
      const ownContext = withoutCodevalancheStudioProjectFolders(executionContext ?? undefined, input.selectedWorkspace)
      const title = body.split("\n", 1)[0]?.trim().slice(0, 120)
      try {
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", input.selectedWorkspace.id), {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(title ? { title } : {}) })
        const payload = readCreatedConversation(response.ok, await response.json().catch(() => null),
          { workspaceId: input.selectedWorkspace.id, exclude: input.conversationId })
        const conversationId = payload.conversation?.id
        if (!response.ok || !conversationId) return false
        writeStoredComposerRunDraftState(input.composerDraftStorageSubject, input.selectedWorkspace.id, conversationId, buildStudioChatComposerRunDraft({
          body, attachments: [], attachmentBatchId: buildStudioChatAttachmentBatchId(),
          ...(target.modelChoice ? buildAgentChatRunChoiceSelection(target.modelChoice, target.id) : { modelId: target.id }),
          reasoningEffort: null, mode: "write", ...(ownContext ? { executionContext: ownContext } : {}),
          workspaceRevision: workspaceRevisionRef.current || buildCodevalancheWorkspaceRevisionToken(input.selectedWorkspace),
        }))
        router.push(buildStudioConversationHref(input.selectedWorkspace.id, conversationId))
        router.refresh()
        return true
      } catch { return false }
    },
    buildId: buildStudioChatPromptDraftId, now: () => new Date().toISOString(),
    marker: (from, to) => studioT("studio.handoff.marker", {from, to}),
    readPermission: target => readAgentHandoffTargetPermission({workspaceId:input.selectedWorkspace.id,workspaceRoot:resolveCodevalancheDesktopStudioWorkspaceRoot(input.selectedWorkspace) ?? "",target,
      resolvePermission: catalog => resolveWorkspaceNativePermissionPreference({harnessId:catalog.harnessId,
        explicitlySelected:nativeDiscovery.nativePermissionsByHarness[catalog.harnessId],
        stored:readStoredWorkspaceNativePermissionPreference({subject:input.composerDraftStorageSubject,workspaceId:input.selectedWorkspace.id,workspaceRoot:input.selectedWorkspace.rootDir,harnessId:catalog.harnessId}),
        appStored:readStoredAppNativePermissionPreference({subject:input.composerDraftStorageSubject,harnessId:catalog.harnessId}),
        conversationModeId:input.conversation?.permissionMode ?? null,entryPoint:nativePermissionEntryPoint,catalog})}),
    select: handleSelectChatModelId,
    patchExecutionContext: context => patchActiveComposerDraft({executionContext:withoutCodevalancheStudioProjectFolders(context ?? undefined, input.selectedWorkspace)}),
    submit: (draft, target) => submitDraftAfterPermission({draft,submittedModelId:target.id,submittedModel:target,isPermissionPolicyCurrent:hasCurrentModelAuthority}),
  })
  // The handoff button lives in the header, just before Activity (owner, 8 Nov 2026).
  const handoffControl = !input.readOnlyReason && !isDraftWorkspaceConversationId(input.conversationId) && readCodevalancheDesktopModeFromGlobal().enabled
            && !coordinatorSurface ? <CodevalancheAgentHandoff
            key={`${activeConversationKey}:${modelAuthorityEpoch}`}
            workspaceId={input.selectedWorkspace.id} conversationId={input.conversationId}
            current={accountAdjustedChatModelOptions.find(option => option.id === (chat.pendingPrompt?.modelId ?? chat.localEntries.at(-1)?.modelId)) ?? selectedChatModel}
            options={accountAdjustedChatModelOptions}
            isCurrent={() => activeConversationKeyRef.current === activeConversationKey && hasCurrentModelAuthority()}
            isBusy={handoffActions.isBusy}
            hasDraft={() => Boolean(chatInputRef.current?.value.trim() || getConversationChatState(activeConversationKey).agentPrompt.trim() || getConversationChatState(activeConversationKey).pendingChatAttachments.length)}
            stop={() => handleStopAgentRun()}
            preview={handoffActions.preview}
            start={handoffActions.start}
            startInNewThread={handoffActions.startInNewThread}
            excludedConnectionIds={agentHandoffExcludedConnectionIds(chat.chatConfiguredConnectionInventory?.entries)}
          /> : null
  return handoffControl
}
