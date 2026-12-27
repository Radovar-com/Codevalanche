/** Local Projects data contracts. References identify durable records, never grants. */
import type { NativeCapabilityFingerprint } from "../agent/codevalancheProjectsNativeCapabilities.ts"
import type { CodevalancheAgentRunStartedPayload } from "../agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentExternalAgentRunInput } from "../agent/codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
export type { NativeCapabilityMatrixRow } from "../agent/codevalancheProjectsNativeCapabilities.ts"

export type ProjectScope = Readonly<{ tenantId: string; principalId: string; projectId: string }>
type ProjectFence = Readonly<{
  lifecycleRevision: number
  controllerTerm: number
  controllerAuthorityRef: string
}>
type ProjectRecord = ProjectScope & Readonly<{ revision: number; createdAt: string; updatedAt: string }>
export type Project = ProjectRecord & ProjectFence & Readonly<{
  profile: "local"
  workspaceIds: readonly string[]
  lifecycle: "active" | "stopped" | "archived" | "deleted"
  autonomy: AutonomyProfile
}> & (
  Readonly<{ mode: "standard"; coordinatorThreadId: null }>
  | Readonly<{ mode: "coordinator"; coordinatorThreadId: string; coordinatorGeneration: number }>
)
export type Assignment = ProjectRecord & Readonly<{
  assignmentId: string
  assignmentRevision: number
  threadId: string
  sourceMessageIds: readonly string[]
  causes: readonly string[]
  supersedes: readonly string[]
  instructions: string
  verificationCriterion: string
  acceptedNativeInputs: readonly Readonly<{ runId: string; turnId: string; nativeInputReceiptRef: string }>[]
}> & (
  Readonly<{ status: "completed"; verifiedOutcomeRefs: readonly string[]; verificationReceiptRef: string }>
  | Readonly<{ status: "pending" | "accepted" | "working" | "failed" | "cancelled" | "superseded" }>
)
type NativeOptionValue = string | number | boolean
type RequestedNativeOption = Readonly<{ key: string }> & (
  Readonly<{ selection: "native_default" }> | Readonly<{ selection: "explicit"; value: NativeOptionValue }>
)
export type TargetExecutionSnapshot = ProjectScope & Readonly<{
  snapshotRef: string
  inventoryRevision: string
  candidateRef: string
  selectedModelId: string
  /** Projects binds an exact model only; the Connections agent_default arm is refused at target capture. */
  modelChoice: Readonly<Exclude<NonNullable<NonNullable<CodevalancheAgentRunStartedPayload["engine"]>["modelChoice"]>, CodevalancheAgentDefaultChoice>>
  nativeOptions: readonly RequestedNativeOption[]
  effort: Readonly<{ selection: "native_default" }> | Readonly<{ selection: "explicit"; value: NonNullable<CodevalancheAgentExternalAgentRunInput["reasoningEffort"]> }>
  nativeParameter: CodevalancheAgentExternalAgentRunInput["nativeParameter"] | null
  nativePermission: CodevalancheNativePermission | null
  nativePermissionRevision: string
  /** Exact native execution context; the logical workspace/recipient metadata below is separate. */
  nativeExecutionContext?: CodevalancheAgentExternalAgentRunInput["executionContext"] | null
  executionContext: Readonly<{ workspaceId: string; workspaceRoot: string; conversationId: string; executorRef: string; executorIncarnation: string }>
  fingerprint: NativeCapabilityFingerprint
  autonomyRevision: number
  contextManifestRef: string
  dataPolicyRevision: string
}>
type AutonomyProfile = Readonly<{
  mode: "controlled" | "automatic" | "autonomous"
  revision: number
  mandate: Readonly<{ instructionRef: string; allowedActions: readonly string[]; restrictions: readonly string[] }>
  nativePermission: Readonly<{ selection: "native_default" }> | Readonly<{ selection: "per_harness" }>
    | Readonly<{ selection: "explicit"; permission: CodevalancheNativePermission; revision: string }>
  missingInformation: "request_human" | "proceed_with_recorded_assumptions"
  explicitUserPins: readonly Readonly<{ key: string; value: string }>[]
}>
