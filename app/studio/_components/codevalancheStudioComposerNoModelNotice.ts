import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { resolveCodevalancheStudioComposerNoModelNotice } from "./codevalancheStudioComposerFirstRun"
import { resolveCodevalancheStudioModelSelection } from "./codevalancheStudioResolvedModelSelection"
import { CODEVALANCHE_CHAT_MODEL_AUTO_ID } from "./codevalancheChatModelPolicy"
import { listAgentChatConfiguredPickerRows } from "./containers/agentChatNativeDefaultSelection.ts"
import type { CodevalancheStudioComposerModelReason } from "./codevalancheStudioComposerModelReadiness"
import { hasCurrentCodevalancheStudioNativePermission } from "./codevalancheStudioComposerSubmitGate"

/**
 * R3 F4: with NOTHING selected the composer's model reason is null, so a
 * composer with no model able to run showed a dead Send and no word about why.
 * This says it, and offers the setup guide's "Connect your AI" step — only once
 * the list has answered and only when no listed model could run.
 */
export function resolveCodevalancheStudioPanelNoModelNotice(input: Pick<
  CodevalancheStudioChatPanelProps,
  "selectedChatModel" | "selectedChatModelId" | "readOnlyReason" | "chatModelsStatus" | "chatModelsLoadFailed" | "orderedChatModelOptions" | "providerConnections"
  | "selectedChatRunModelChoice" | "configuredConnectionInventory"
>): "connect" | null {
  // "Automatic" of a connected account is a selection with no model id.
  const hasSelectedModel = Boolean(input.selectedChatModel?.id ?? input.selectedChatModelId) || Boolean(input.selectedChatRunModelChoice)
  return resolveCodevalancheStudioComposerNoModelNotice({
    readOnly: Boolean(input.readOnlyReason),
    // Only a list the host actually answered can say "nothing is connected";
    // a failed read is not that answer (R3 F13) and offers its own retry. A
    // `fallback` list is otherwise an answer: on a clean machine the host says
    // `degraded` because the local engine has nothing to serve yet, and reading
    // every fallback as "still loading" left a first run with a grey Send and
    // no word about why (exploratory pass, 20 Oct 2026).
    loading: input.chatModelsStatus === "loading" || input.chatModelsLoadFailed === true,
    hasSelectedModel,
    // "Auto" picks among the others; with none of them able to run it is not
    // a model of its own, and counting it hid this notice on every first run.
    // The rows of an account added inside the app are offered from the
    // configured connections, not from this list: they are connected too.
    anyRunnable: hasSelectedModel || listAgentChatConfiguredPickerRows(input.configuredConnectionInventory).length > 0 || (input.orderedChatModelOptions ?? []).some((option) =>
      option.id !== CODEVALANCHE_CHAT_MODEL_AUTO_ID && resolveCodevalancheStudioModelSelection({
        requestedModelId: option.id,
        options: [option],
        connections: input.providerConnections ?? null,
      }).runnable),
  })
}

/** Every refused panel selection has a visible reason and a connection repair. */
export function resolveCodevalancheStudioPanelModelReason(runnable: boolean, reason: CodevalancheStudioComposerModelReason | null): CodevalancheStudioComposerModelReason | null {
  return runnable ? null : reason ?? {
    message: { key: "studio.previewAnnotation.turn.modelBinding" }, detail: null, fix: "providers",
  }
}

/** One captured harness feeds both the permission picker and the visible Send refusal. */
export function resolveCodevalancheStudioPanelComposerModelState(input: Pick<CodevalancheStudioChatPanelProps,
  "selectedChatRunModelChoice" | "selectedChatModel" | "nativePermission" | "nativePermissionPolicyReady" | "nativePermissionDiscoveryStatus">,
  runnable: boolean, reason: CodevalancheStudioComposerModelReason | null) {
  const selectedModelReason = resolveCodevalancheStudioPanelModelReason(runnable, reason)
  const selectedPermissionHarnessId = input.selectedChatRunModelChoice?.harnessId ?? input.selectedChatModel?.modelChoice?.harnessId ?? null
  const nativePermissionReady = hasCurrentCodevalancheStudioNativePermission({ harnessId: selectedPermissionHarnessId, permission: input.nativePermission, policyReady: input.nativePermissionPolicyReady })
  const composerModelReason = selectedModelReason ?? (nativePermissionReady ? null : {
    message: { key: input.nativePermissionDiscoveryStatus === "error" ? "studio.permission.status.unavailable.description" as const : "studio.permission.status.checking.description" as const },
    detail: null, fix: null,
  })
  return { selectedPermissionHarnessId, nativePermissionReady, composerModelReason }
}
