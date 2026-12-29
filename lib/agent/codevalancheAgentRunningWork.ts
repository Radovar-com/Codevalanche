import type { CodevalancheAgentPlanActivity } from "./codevalancheAgentPlanEnvelope.ts"
import type { LiveRunFrame } from "./codevalancheLiveStream.ts"
import type { CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import type { CodevalancheAgentStudioProjectionStatus } from "./codevalancheAgentStudioProjection.ts"

/** Where the run came from. Automations are joined in by the caller. */
type CodevalancheRunningWorkOrigin = "conversation" | "automation"

/** Why the run is parked. Null means it is simply working. */
export type CodevalancheRunningWorkAttention = "approval" | "question"

/**
 * Whether this surface is willing to call the run alive.
 *
 * `stale` never means "finished" — the run may well be recoverable, and it
 * stays in the list so it can still be reached. It means "nothing here has
 * moved and no worker holds it", which is the only honest thing to say about a
 * row whose last event is three days old.
 */
type CodevalancheRunningWorkLiveness = "live" | "stale"

export type CodevalancheRunningWorkItem = {
  runId: string
  origin: CodevalancheRunningWorkOrigin
  /** Set only for `origin: "automation"`; the schedule that started the run. */
  automationId: string | null
  status: CodevalancheAgentStudioProjectionStatus
  summary: string
  workspaceId: string | null
  workspaceRoot: string | null
  workspaceRootRef: string | null
  conversationId: string | null
  engineLabel: string | null
  /** Immutable binding for browser activity; absent on legacy runs, never guessed from a label. */
  runProviderDriverId?: CodevalancheProviderDriverId
  runModelId?: string
  startedAt: string | null
  /**
   * Server-derived, from the run's own `run.started` timestamp and the server
   * clock. Null when the run carries no usable start timestamp — a surface
   * must then say nothing rather than claim "0s".
   */
  elapsedMs: number | null
  /**
   * Milliseconds since this run last wrote any event, on the server clock.
   * Null when `lastTs` is missing or unparseable — which is read as "cannot
   * vouch for it", never as "fresh".
   */
  lastEventAgeMs: number | null
  /** See `CodevalancheRunningWorkLiveness`. */
  liveness: CodevalancheRunningWorkLiveness
  /** True when a worker lease vouched for a run whose event tail was already old. */
  rescuedByWorkerLease: boolean
  needsAttention: CodevalancheRunningWorkAttention | null
  /** The approval or question the run is parked on, for a deep link. */
  attentionId: string | null
  /** The approval request's journal sequence, when supplied by the running-work feed. */
  attentionRevision?: number
  /** How many approvals of this turn wait, only when more than one does: the answer to an older one changes nothing else here. */
  attentionCount?: number
  currentActivity: CodevalancheAgentPlanActivity | null
  /** The plan step marked in progress, in the harness's own words. */
  currentStepTitle: string | null
  /** Since when that step is the current one (ISO); sent only by the native list, and only with a title. */
  currentStepAt?: string
  /** Plan steps done and in all, when the run published a plan; absent otherwise (and on the native list). */
  planStepsDone?: number
  planStepsTotal?: number
  activeChildCount: number
  childCount: number
  cancelRequested: boolean
  lastTs: string
  lastSeq: number
}

/** Frames after transport decoding and authorization, scoped to one renderer attachment. */
export type CodevalancheRunningWorkObservationFrame = LiveRunFrame<CodevalancheRunningWorkItem>
export type RunningWorkIdentity = Pick<CodevalancheRunningWorkItem, "runId" | "origin" | "status" | "liveness">
export type RunningWorkTransportFrame = LiveRunFrame<CodevalancheRunningWorkItem | RunningWorkIdentity>
