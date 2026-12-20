import { buildCodevalancheChatProjection } from "./codevalancheChatProjection.ts"
import type { BuildCodevalancheAgentStudioProjectionInput, CodevalancheAgentStudioCoreProjection, CodevalancheAgentStudioProjection } from "./codevalancheAgentStudioProjectionTypes.ts"
// The Studio API surface. The owner-only presenters stay internal to codevalancheChatProjection.ts.
export {
  CODEVALANCHE_AGENT_STUDIO_RUN_HISTORY_ROW_VERSION,
  buildCodevalancheAgentStudioRunHistoryRow,
  matchesCodevalancheAgentStudioRunHistoryFilters,
  compareCodevalancheAgentStudioRunHistoryItems,
  buildCodevalancheAgentStudioRunHistory,
  CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_REASON,
  CODEVALANCHE_AGENT_RUN_STOPPED_WHEN_APP_CLOSED_SUMMARY,
  wasCodevalancheAgentRunStoppedWhenAppClosed,
  resolveCodevalancheAgentStudioWorkspaceRootFromRef,
  normalizeCodevalancheAgentStudioWorkspaceRoot,
  buildCodevalancheAgentStudioTimeline,
  buildCodevalancheAgentStudioProofCard,
  extractChangedPathsFromUnifiedDiff,
  redactCodevalancheAgentStudioProjectionText,
  projectCodevalancheAgentStudioContextOccupancy,
} from "./codevalancheChatStudioPresentation.ts"
export type {
  CodevalancheAgentStudioRunHistoryRow,
  CodevalancheAgentStudioProjectionStatus,
  CodevalancheAgentStudioExternalDiffPreview,
  CodevalancheAgentStudioRemoteApproval,
  CodevalancheAgentStudioPendingApproval,
  CodevalancheAgentStudioPlanProposal,
  CodevalancheAgentStudioExternalDiffDecision,
  CodevalancheAgentStudioCodexRun,
  CodevalancheAgentStudioContextOccupancy,
  CodevalancheAgentStudioRunFileSafetyEntry,
  CodevalancheAgentStudioWorkspaceMutationAudit,
  CodevalancheAgentStudioProofClaimStatus,
  CodevalancheAgentStudioProofClaim,
  CodevalancheAgentStudioProofCardStatus,
  CodevalancheAgentStudioProofCard,
  CodevalancheAgentStudioTimelineTone,
  CodevalancheAgentStudioTimelineItem,
  CodevalancheAgentStudioCancellationState,
  CodevalancheAgentStudioRunHistoryItem,
  CodevalancheAgentStudioProjection,
  BuildCodevalancheAgentStudioProjectionInput,
  CodevalancheAgentStudioCoreProjection,
} from "./codevalancheChatStudioPresentation.ts"

/** Compatibility selectors; one normalized state/projection path backs every surface. */
export function buildCodevalancheAgentStudioCoreProjection(input: BuildCodevalancheAgentStudioProjectionInput): CodevalancheAgentStudioCoreProjection {
  return buildCodevalancheChatProjection({ ...input, view: "core" }).core!
}

export function buildCodevalancheAgentStudioProjection(input: BuildCodevalancheAgentStudioProjectionInput): CodevalancheAgentStudioProjection {
  return buildCodevalancheChatProjection({ ...input, view: "studio" }).studio!
}
