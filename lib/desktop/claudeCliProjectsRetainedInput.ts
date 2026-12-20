import type { ProjectScope, TargetExecutionSnapshot } from "../projects/codevalancheProjectsContracts.ts"
import { type ClaudeCliProjectsEffectiveSelection } from "./claudeCliProjectsEffectiveSelection.ts"
import { type ClaudeCliProjectsRetainedObservation, type ClaudeCliProjectsRetainedClaimFact } from "./claudeCliProjectsRetainedTurn.ts"

type ClaudeCliProjectsRetainedPreparationPhase = "assigned" | "claiming" | "claimed"
/** Private server preparation only. JSON copies, refs and native input markers grant nothing. */
export type CodevalancheProjectsRetainedNativeAttemptDescriptor = ProjectScope & Readonly<{
  v: 1; mode: "retained_native_turn"; operationId: string; planHash: string; runId: string
  workspaceId: string; conversationId: string; workspaceRoot: string; target: TargetExecutionSnapshot
  observation: ClaudeCliProjectsRetainedObservation; selection: ClaudeCliProjectsEffectiveSelection
  observationRef: string; assignmentRef: string; processIncarnationRef: string; turnIncarnationRef: string
  anchorRef: string; namespaceRef: string; drivingPredecessorRunId: string; offerRevision: string
  carriedContext: Readonly<{ attemptRef: string; contextManifestRef: string; contextManifestDigest: string }>
  contextManifestRef: string; contextManifestDigest: string; nativeInputSha256: string
  /** Required current journal/registry/caller/source/term fence, including exact committed native input. Read-only, synchronous. */
  verifyPreparationCurrent(phase: ClaudeCliProjectsRetainedPreparationPhase): boolean
  /** Root-owned atomic activation. Must validate the actual current claim and return strict void synchronously. */
  activateClaim(fact: ClaudeCliProjectsRetainedClaimFact): void
}>
