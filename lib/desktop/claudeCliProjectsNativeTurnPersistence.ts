import type { ClaudeCliProjectsRetainedAnchor, ClaudeCliProjectsRetainedObservation, ClaudeCliProjectsNativeTurnDiagnostic, ClaudeCliProjectsRetainedParking } from "./claudeCliProjectsRetainedTurn.ts"
import type { ClaudeCliNativeNoticePort } from "./claudeCliHarnessTurns.ts"
import type { ProjectsNativeTurnRecordedReceipt } from "../projects/codevalancheProjectsNativeTurnObligations.ts"

/** Private, captured persistence only. This port never authorizes a read, native input or an action. */
export type ClaudeCliProjectsNativeTurnPersistencePort = Readonly<{
  recordObserved(observation: ClaudeCliProjectsRetainedObservation): ProjectsNativeTurnRecordedReceipt | Promise<ProjectsNativeTurnRecordedReceipt>
  recordDiagnostic(observation: ClaudeCliProjectsRetainedObservation, diagnostic: ClaudeCliProjectsNativeTurnDiagnostic): void | Promise<void>
  /** Exact actual parking origin; independent of whether an admission host exists. */
  captureNoticeIngress?(parking: ClaudeCliProjectsRetainedParking): ClaudeCliNativeNoticePort | null
}>
export type ClaudeCliProjectsNativeTurnPersistenceStatus = "recorded" | "unqualified" | "failed"
export type ClaudeCliProjectsNativeTurnPersistenceCapture = (input: Readonly<{
  runId: string; sessionId: string; anchor: ClaudeCliProjectsRetainedAnchor
}>) => ClaudeCliProjectsNativeTurnPersistencePort
