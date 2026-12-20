import {
  hasWorkspaceRevisionSensitiveDraftWork,
  isOlderWorkspaceRevisionObservation,
  normalizeWorkspaceRevisionToken,
} from "./studioComposerDraftStorage.ts"

type AgentChatWorkspaceRevisionWork = {
  agentPrompt: string
  pendingAttachmentCount: number
  pendingPromptCreatedAt: string | null
  queuedPromptCount: number
}

type AgentChatWorkspaceRevisionTransitionInput = {
  currentWorkspaceId: string
  observedWorkspaceId: string
  currentRevision: string
  currentUpdatedAt: string
  latestObservedUpdatedAt: string
  activeDraftWorkspaceRevision: string
  isRunningAgent: boolean
  work: AgentChatWorkspaceRevisionWork
}

export type AgentChatWorkspaceRevisionTransition =
  | { kind: "workspace_changed"; currentRevision: string; updatedAt: string }
  | { kind: "ignore_older_observation" }
  | { kind: "clear_matching_notice"; currentRevision: string; updatedAt: string }
  | { kind: "rebase_running_agent"; currentRevision: string; updatedAt: string }
  | { kind: "raise_notice"; previousRevision: string; currentRevision: string; updatedAt: string }
  | { kind: "apply_revision"; currentRevision: string; updatedAt: string }

export function buildAgentChatWorkspaceRevisionTransition(
  input: AgentChatWorkspaceRevisionTransitionInput,
): AgentChatWorkspaceRevisionTransition {
  const currentRevision = normalizeWorkspaceRevisionToken(input.currentRevision) || input.currentRevision
  if (input.observedWorkspaceId !== input.currentWorkspaceId) {
    return {
      kind: "workspace_changed",
      currentRevision,
      updatedAt: input.currentUpdatedAt,
    }
  }

  if (isOlderWorkspaceRevisionObservation(input.currentUpdatedAt, input.latestObservedUpdatedAt)) {
    return { kind: "ignore_older_observation" }
  }

  if (input.activeDraftWorkspaceRevision === currentRevision) {
    return {
      kind: "clear_matching_notice",
      currentRevision,
      updatedAt: input.currentUpdatedAt,
    }
  }

  if (input.isRunningAgent) {
    return {
      kind: "rebase_running_agent",
      currentRevision,
      updatedAt: input.currentUpdatedAt,
    }
  }

  if (hasWorkspaceRevisionSensitiveDraftWork(input.work)) {
    return {
      kind: "raise_notice",
      previousRevision: input.activeDraftWorkspaceRevision,
      currentRevision,
      updatedAt: input.currentUpdatedAt,
    }
  }

  return {
    kind: "apply_revision",
    currentRevision,
    updatedAt: input.currentUpdatedAt,
  }
}
