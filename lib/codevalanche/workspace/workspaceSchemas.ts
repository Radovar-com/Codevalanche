// The shapes the studio reads, by one name. Domain ownership lives in ./schemas/*.ts.
export type { CodevalancheWorkspaceAgentLoopRun } from "./schemas/agent-loop.ts"
export type { CodevalancheWorkspaceAgentRequestMode } from "./schemas/agent-loop-intent.ts"
export type {
  CodevalancheWorkspaceActivityLedgerEntry,
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceActivityLedgerStatus,
  CodevalancheWorkspaceConversationEntry,
  CodevalancheWorkspaceConversationReport,
} from "./schemas/delivery.ts"
export type {
  CodevalancheWorkspaceAgentCoordinationFileDiff,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceRunningReview,
  CodevalancheWorkspaceSnapshotConflictAuthority,
} from "./schemas/history.ts"
export type {
  CodevalancheWorkspaceFileTemplateOption,
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspaceNewFileChoice,
  CodevalancheWorkspaceStudioModelPreference,
  CodevalancheWorkspaceSummary,
  CodevalancheWorkspaceTreeEntry,
} from "./schemas/manifest.ts"
export type { CodevalancheWorkspacePreviewSession } from "./schemas/preview.ts"
export type {
  CodevalancheWorkspaceAssistantFileChange,
  CodevalancheWorkspaceTemplateId,
} from "./schemas/shared.ts"
export type { CodevalancheWorkspaceConformanceReport } from "../../contracts/workspace/workspaceConformanceContract.ts"
export type { CodevalancheWorkspaceVisualDiffContract } from "./visualDiffContract.ts"
