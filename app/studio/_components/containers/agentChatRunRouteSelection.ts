import type { CodevalancheWorkspaceAgentRequestMode } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import type { CodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
export type AgentChatRunRouteDecision =
  | { kind: "desktop-protocol" }
  | { kind: "blocked"; message: string; restoreDraft: true }

// Queue claiming is a durability boundary, not merely a UI scheduling choice.
// Only these routes return a control-plane run id that can be recovered and
// settled after a renderer restart. The other routes must be refused before a
// queue row is claimed, rather than creating an unfinishable durable claim.
export function isAgentChatQueueDurablyClaimableRoute(route: AgentChatRunRouteDecision) {
  return route.kind === "desktop-protocol"
}

/** Live register #84: looked up when the route is decided, in the person's language. */
export function readAgentChatDesktopAgentWorkspaceRequiredMessage(): string {
  return studioT("studio.runFlow.openWorkspaceFirst")
}

/**
 * The exact `connection × model × harness` binding a run executes through
 * (owner decision 2026-08-17: no alias, no silent fallback). A run is exactly
 * bound only when all three are present.
 *
 * A QUEUED follow-up carries its OWN binding on the draft. When the container
 * resolves a queued row it looks its model up in the conversation's current
 * `chatModelOptions`; that lookup misses whenever the row's model has left the
 * options (a conversation with no stored model, or a model list reloaded after
 * the preceding run changed the workspace revision). Deriving the binding only
 * from that (now null) option refused the row as "blocked" with restoreDraft,
 * so a legitimately claimable follow-up was restored to the composer, released,
 * and re-claimed every lease -- the queued follow-up bounce loop (owner,
 * 2026-09-11). Falling back to the draft's own choice keeps a self-describing
 * row runnable; a row that truly carries no exact binding still refuses.
 */
export function agentChatDraftHasExactModelChoice(
  modelChoice:
    | { connectionId?: unknown; modelId?: unknown; harnessId?: unknown }
    | null
    | undefined,
): boolean {
  return Boolean(modelChoice?.connectionId && modelChoice.modelId && modelChoice.harnessId)
}

/**
 * THE check a NEW turn's binding passes before anything is sent — one function
 * for the composer and for every other surface that starts a turn (the preview
 * annotation).
 *
 * It is the desktop admission authority's own rule
 * (`resolveCodevalancheDesktopExternalAgentExecutionAuthority`): an account and
 * a harness, and a driver and model that ARE the model the person selected.
 * The annotation used to check only account/model/harness
 * (`agentChatDraftHasExactModelChoice`, which stays for queued rows that carry
 * their own binding), so a binding with no driver, or one left over from
 * another model, was sent and bounced by the server with its own error code
 * instead of being refused here in words, with the pins kept (lane L2-A).
 */
export function agentChatModelChoiceBindsSelection(input: {
  selectedModelId: string
  modelChoice:
    | { connectionId?: unknown; driverId?: unknown; modelId?: unknown; harnessId?: unknown }
    | null
    | undefined
}): boolean {
  const choice = input.modelChoice
  if (!choice || !isFilledString(choice.connectionId) || !isFilledString(choice.harnessId)) return false
  const selection = classifyCodevalancheModelSelection(input.selectedModelId)
  return selection.kind === "qualified"
    && selection.driverId === choice.driverId
    && selection.modelId === choice.modelId
}

function isFilledString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function selectAgentChatRunRoute(input: {
  mode: CodevalancheWorkspaceAgentRequestMode
  submittedPrompt: string
  submittedModelId: string
  attachmentCount: number
  selectedLocalModelIsRunnable: boolean
  selectedLocalModelIsCodingEnabled?: boolean
  hasDesktopModelWorkspaceRoot: boolean
  desktopModeEnabled: boolean
  hasDesktopModeWorkspaceRoot: boolean
  hasExactModelChoice: boolean
}): AgentChatRunRouteDecision {
  if (!input.hasExactModelChoice) {
    return {
      kind: "blocked",
      message: studioT("studio.runFlow.selectExactBinding"),
      restoreDraft: true,
    }
  }
  // The native run protocol is authenticated HTTP. An Electron preload marker
  // is not needed to submit an exact server-discovered binding from Studio;
  // the server still resolves the root against this tenant's registered workspaces.
  if (!input.hasDesktopModeWorkspaceRoot || !input.hasDesktopModelWorkspaceRoot) {
    return {
      kind: "blocked",
      message: readAgentChatDesktopAgentWorkspaceRequiredMessage(),
      restoreDraft: true,
    }
  }
  return { kind: "desktop-protocol" }
}

/** Separate model-less route; server source/configuration admission still decides execution. */
export function selectAgentChatRunChoiceRoute(input: {
  modelChoice: CodevalancheAgentDefaultChoice
  modelId?: never
  selectedModelId?: never
  hasDesktopModelWorkspaceRoot: boolean
  hasDesktopModeWorkspaceRoot: boolean
}): AgentChatRunRouteDecision {
  try { if (!readCodevalancheAgentDefaultRunSelection(input)) throw new StudioContainerError("invalid_model_choice") }
  catch { return { kind: "blocked", message: studioT("studio.runFlow.selectExactBinding"), restoreDraft: true } }
  if (!input.hasDesktopModelWorkspaceRoot || !input.hasDesktopModeWorkspaceRoot) return {
    kind: "blocked", message: readAgentChatDesktopAgentWorkspaceRequiredMessage(), restoreDraft: true,
  }
  return { kind: "desktop-protocol" }
}
