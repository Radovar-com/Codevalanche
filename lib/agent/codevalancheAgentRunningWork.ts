/**
 * "What is running right now", across every conversation in this profile.
 *
 * The gap this closes was measured on 0.2.6475 (COMPUTER-USE-TEST-20260904,
 * D17 and D42): two runs were live in the same project and NOTHING in the app
 * listed them; the approval one of them raised at 19:45:24 was invisible until
 * the conversation that owned it was reopened by hand. The durable event log
 * knew all of it the whole time. Nothing read it that way.
 *
 * The run history builder in codevalancheAgentStudioProjection.ts answers a
 * different question — "what has this workspace done" — and answers it by
 * replaying EVERY run in the store. That is the right cost for a history page
 * opened by hand and the wrong cost for a surface that refreshes while work is
 * happening, so this builder skips a run whose event tail is already terminal
 * BEFORE replaying it. On a store where most runs are finished that is the
 * difference between replaying all of them and replaying the two that matter.
 *
 * It also carries the three things the history item does not have and a live
 * surface cannot do without:
 *   - `startedAt` + a server-computed `elapsedMs`, because `durationMs` on the
 *     history item is null until a run FINISHES, which is exactly when a
 *     running surface stops caring;
 *   - `needsAttention`, so a run parked on an approval or a question can be
 *     announced from outside the conversation that raised it;
 *   - the current activity and the live subagent count, as FACTS (structured
 *     activity, integers) so the client renders them through the localization
 *     bundles instead of the server shipping English.
 *
 * LIVENESS. A non-terminal event tail is not evidence that a run is alive. On
 * the owner's own profile (102.1 MB, 51746 events, 335 runs, measured
 * 2026-09-05) seventeen runs replay to a live status and NOT ONE of them has
 * written an event in the last eighteen hours; four are parked on approvals,
 * two of those since 2026-07-19. A surface that announces "Runs waiting for
 * you: 4" forever is worse than no surface at all. So every row carries
 * `liveness`, decided by two independent signals: the age of the run's own
 * last event, and — only for a row whose tail is already old — the worker
 * lease, the one thing on disk that ties a run to a real pid. A row that fails
 * both is `stale`: still listed and still reachable, never announced, never
 * counted as live work.
 *
 * Pure: no clock of its own, no I/O. `nowMs` is passed in; the lease probe is
 * injected by the route.
 */
import type { CodevalancheAgentPlanActivity } from "./codevalancheAgentPlanEnvelope.ts"
import type { WorkspaceCoordinatorSummaryHint } from "../codevalanche/workspace/workspaceCoordinatorSummary.ts"
import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import {
  replayCodevalancheAgentRun,
  type CodevalancheAgentEvent,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheAgentStudioCoreProjection,
  type CodevalancheAgentStudioProjectionStatus,
} from "./codevalancheAgentStudioProjection.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"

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

/**
 * How long a run may go without writing ANY event before this surface stops
 * calling it live.
 *
 * Ten minutes, and the number only has to be right in one direction. A run
 * that is executing writes events continuously, so it never comes close. A run
 * parked on an approval writes nothing while it waits — which is exactly the
 * row this feature exists for — so an age bound on its own would demote it ten
 * minutes after the user walked away. That is what the worker lease is for: a
 * parked run whose worker still heartbeats stays live for as long as it waits,
 * and only a run with no worker AND no events falls through.
 */
const CODEVALANCHE_RUNNING_WORK_STALE_AFTER_MS = 10 * 60 * 1000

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
export type CodevalancheRunningWorkObservationFrame = {
  epoch: string
  seq: number
  coordinatorSummaryHint?: WorkspaceCoordinatorSummaryHint | null
} & (
  | { kind: "snapshot"; rows: readonly CodevalancheRunningWorkItem[]; serverNowMs: number }
  | {
    kind: "delta"
    changed: readonly CodevalancheRunningWorkItem[]
    deleted: readonly string[]
    serverNowMs?: number
    /** A complete permutation when the producer changes the row order. */
    runOrder?: readonly string[]
  }
)

export type CodevalancheRunningWorkSnapshot = {
  /** The server clock at the moment the snapshot was built. */
  serverNowMs: number
  items: CodevalancheRunningWorkItem[]
  /** The bound `liveness` was decided against, echoed so a client can explain it. */
  staleAfterMs: number
  /** How many rows this surface will call live, and how many it will not. */
  counts: { live: number; stale: number }
  /** How many runs the store held, and how many needed a replay to decide. */
  scanned: { runs: number; replayed: number }
}

export type CodevalancheRunningWorkBuildInput = {
  nowMs: number
  /** Defaults to `CODEVALANCHE_RUNNING_WORK_STALE_AFTER_MS`. */
  staleAfterMs?: number
  /**
   * The worker-lease probe. Called ONLY for a run whose event tail is already
   * older than the bound, so a store full of busy runs costs no filesystem
   * work at all. Absent means "no evidence either way", and the age bound then
   * settles it alone.
   */
  isWorkerActive?: (runId: string) => boolean
}

const TERMINAL_EVENT_KINDS = new Set(["run.finished", "run.failed", "run.cancelled"])

/**
 * A status that means "work is still happening or a person has to act":
 * `listedAsRunningWork` in the one status table
 * (`codevalancheAgentRunStatusTable.ts`).
 *
 * `interrupted` is deliberately IN: an interrupted run is one the app lost the
 * stream to, and hiding it is how a user ends up with a run they cannot reach.
 * `external_diff_ready` is in because the server has not finished the run yet:
 * one that stays there is a run nothing else would show.
 */
export function isCodevalancheRunningWorkStatus(
  status: CodevalancheAgentStudioProjectionStatus,
): boolean {
  return hasCodevalancheAgentRunStatusCapability(status, "listedAsRunningWork")
}

export function buildCodevalancheAgentRunningWork(
  events: readonly CodevalancheAgentEvent[],
  input: CodevalancheRunningWorkBuildInput,
): CodevalancheRunningWorkSnapshot {
  const byRun = new Map<string, CodevalancheAgentEvent[]>()
  for (const event of events) {
    if (!event.runId) continue
    const runEvents = byRun.get(event.runId)
    if (runEvents) runEvents.push(event)
    else byRun.set(event.runId, [event])
  }
  const candidates: CodevalancheRunningWorkCandidate[] = []
  for (const [runId, runEvents] of byRun) {
    // The cheap half. A run that already wrote a terminal event is finished no
    // matter what the replay would say, so it never gets replayed.
    if (runEvents.some((event) => TERMINAL_EVENT_KINDS.has(event.kind))) continue
    candidates.push({ runId, events: runEvents })
  }
  return buildCodevalancheAgentRunningWorkFromCandidates(candidates, byRun.size, input)
}

/** One non-terminal run and its events: the only input a row actually needs. */
export type CodevalancheRunningWorkCandidate = {
  runId: string
  events: readonly CodevalancheAgentEvent[]
}

/**
 * The builder, given only the runs that can possibly produce a row.
 *
 * This is the entry point the Running route uses. `buildCodevalancheAgentRunningWork`
 * above does the same work but has to be handed the WHOLE journal to find the
 * candidates in it, and on the reference profile that is 121491 events read,
 * parsed and grouped so that 27 of 402 runs can be replayed. The run-summary
 * projection already knows which 27 those are without reading an event, so the
 * route asks for those and passes them here.
 *
 * `totalRuns` is stated by the caller because the candidates alone cannot say
 * how many runs the journal holds, and `scanned.runs` is a number the surface
 * reports. A caller that knows only its candidates must say so rather than
 * letting the count quietly become "27 runs exist".
 */
function buildCodevalancheAgentRunningWorkFromCandidates(
  candidates: readonly CodevalancheRunningWorkCandidate[],
  totalRuns: number,
  input: CodevalancheRunningWorkBuildInput,
): CodevalancheRunningWorkSnapshot {
  const items: CodevalancheRunningWorkRowSeed[] = []
  let replayed = 0
  for (const candidate of candidates) {
    // A terminal tail is still refused, so this entry point cannot be used to
    // smuggle a finished run into the live list by mislabelling it. Counted as
    // replayed only when it was actually a candidate, which is what
    // `scanned.replayed` has always meant.
    if (candidate.events.some((event) => TERMINAL_EVENT_KINDS.has(event.kind))) continue
    replayed += 1
    const row = buildCodevalancheAgentRunningWorkRow(candidate)
    if (row) items.push(row)
  }
  return composeCodevalancheAgentRunningWorkSnapshot(items, { runs: totalRuns, replayed }, input)
}

/**
 * ONE row, from one run's events.
 *
 * Split out of the loop above so a caller can rebuild the row of the run that
 * MOVED and keep the rows of the runs that did not. Lane P6 measured why that
 * matters: on the owner's journal a poll that finds the durable log unchanged
 * costs 204 ms, and a poll that arrives after a single append anywhere in the
 * journal cost 4 534 ms and 86 MB of heap, because the route's memo was keyed on
 * the journal's committed version and threw away all 27 rows. 26 of those
 * rebuilds were of runs that had not changed by one byte.
 *
 * Returns null when the run replays to a status this surface does not list --
 * which is a VERDICT about that run, as cacheable as a row and as cheap to
 * remember.
 *
 * Pure: the clock fields it fills in are recomputed by
 * `composeCodevalancheAgentRunningWorkSnapshot` on every tick, so a remembered
 * row is never served with a stale elapsed or a stale liveness.
 */
export function buildCodevalancheAgentRunningWorkRow(
  candidate: CodevalancheRunningWorkCandidate,
): CodevalancheRunningWorkRowSeed | null {
  const runEvents = candidate.events
  if (runEvents.some((event) => TERMINAL_EVENT_KINDS.has(event.kind))) return null
  const sorted = orderCodevalancheAgentRunEventsBySeq(runEvents)
  const state = replayCodevalancheAgentRun(sorted)
  const projection = buildCodevalancheAgentStudioCoreProjection({ state, events: sorted })
  if (!isCodevalancheRunningWorkStatus(projection.status)) return null
  const last = sorted[sorted.length - 1]
  const startedAt = sorted.find((event) => event.kind === "run.started")?.ts ?? null
  const workspaceRootRef = state.workspace?.rootRef || null
  const children = collectLatestChildActivities(projection.childActivities)
  const attention = resolveAttention(projection)
  return {
    runId: candidate.runId,
    origin: "conversation",
    automationId: null,
    status: projection.status,
    summary: projection.summary,
    workspaceId: state.workspace?.id || null,
    workspaceRoot: readWorkspaceRootFromRef(workspaceRootRef),
    workspaceRootRef,
    conversationId: state.workspace?.conversationId || null,
    engineLabel: state.engine?.selectedModelId || null,
    ...(isCodevalancheProviderDriverId(state.engine?.modelChoice?.driverId) ? { runProviderDriverId: state.engine.modelChoice.driverId } : {}),
    ...(state.engine?.modelChoice?.modelId ? { runModelId: state.engine.modelChoice.modelId } : {}),
    startedAt,
    needsAttention: attention.kind,
    attentionId: attention.id,
    currentActivity: projection.agentPlan?.activity ?? null,
    currentStepTitle: resolveCurrentStepTitle(projection),
    ...(projection.agentPlan?.steps.length ? { planStepsDone: projection.agentPlan.steps.filter((step) => step.state === "done").length,
      planStepsTotal: projection.agentPlan.steps.length } : {}),
    activeChildCount: children.filter((child) => child.status === "working").length,
    childCount: children.length,
    cancelRequested: projection.cancellation.requested
      || projection.status === "cancel_requested",
    lastTs: last?.ts || "",
    lastSeq: last?.seq || 0,
  }
}

/**
 * A row before the clock touched it.
 *
 * The four fields a row carries that depend on WHEN it is served -- elapsed, the
 * age of the last event, the liveness those decide, and whether a worker lease
 * rescued it -- are not in here at all. They are computed once per tick by
 * `composeCodevalancheAgentRunningWorkSnapshot`, for a seed just built and for
 * one remembered from a previous tick alike.
 *
 * Keeping them OUT of the type rather than filling them in and overwriting them
 * is what makes the split safe two ways: a remembered row can never be served
 * with a stale liveness, and the worker-lease probe -- which touches the
 * filesystem -- is asked about a run exactly once per tick instead of twice.
 */
export type CodevalancheRunningWorkRowSeed = Omit<
  CodevalancheRunningWorkItem,
  "elapsedMs" | "lastEventAgeMs" | "liveness" | "rescuedByWorkerLease"
>

/**
 * A run's events in `seq` order, WITHOUT a copy when they already are.
 *
 * The indexed read returns a run's events in journal order, and a run's events
 * are appended in `seq` order, so the ordinary case is already sorted. The
 * previous spelling copied the array unconditionally before sorting it -- one
 * copy per candidate on every rebuild, 27 of them on the reference profile, for no
 * change in the result. A log that genuinely interleaves out of order is still
 * sorted, on a copy, because the caller's array (the resident set's own array)
 * must not be reordered under it.
 */
function orderCodevalancheAgentRunEventsBySeq(
  events: readonly CodevalancheAgentEvent[],
): readonly CodevalancheAgentEvent[] {
  for (let index = 1; index < events.length; index += 1) {
    if ((events[index] as CodevalancheAgentEvent).seq < (events[index - 1] as CodevalancheAgentEvent).seq) {
      return [...events].sort((left, right) => left.seq - right.seq)
    }
  }
  return events
}

/**
 * The rows, ordered, counted, and with their clock-derived fields computed from
 * THIS tick's clock.
 *
 * One place computes elapsed, the age of the last event and the liveness those
 * two decide, whether the row was just built or remembered from a previous tick.
 * That is what makes remembering a row safe: nothing clock-shaped survives a
 * tick.
 */
export function composeCodevalancheAgentRunningWorkSnapshot(
  items: readonly CodevalancheRunningWorkRowSeed[],
  scanned: { runs: number; replayed: number },
  input: CodevalancheRunningWorkBuildInput,
): CodevalancheRunningWorkSnapshot {
  const staleAfterMs = resolveStaleAfterMs(input.staleAfterMs)
  const refreshed = items.map((item): CodevalancheRunningWorkItem => {
    const startedAtMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN
    const liveness = resolveLiveness(item.runId, item.lastTs, {
      nowMs: input.nowMs,
      staleAfterMs,
      isWorkerActive: input.isWorkerActive,
    })
    return {
      ...item,
      // A run whose own `startedAt` cannot be parsed has no elapsed to state,
      // now or on any previous tick, so this says nothing rather than carrying a
      // number forward.
      elapsedMs: Number.isFinite(startedAtMs) ? Math.max(0, input.nowMs - startedAtMs) : null,
      lastEventAgeMs: liveness.lastEventAgeMs,
      liveness: liveness.liveness,
      rescuedByWorkerLease: liveness.rescuedByWorkerLease,
    }
  })
  // Runs that need the user come first; inside each half the longest-running
  // one leads. A list ordered by last event would reshuffle itself every time
  // any run wrote a token, which is unreadable while three of them work.
  refreshed.sort(compareRunningWorkItems)
  return {
    serverNowMs: input.nowMs,
    items: refreshed,
    staleAfterMs,
    counts: countLiveness(refreshed),
    scanned,
  }
}

function compareRunningWorkItems(
  left: CodevalancheRunningWorkItem,
  right: CodevalancheRunningWorkItem,
): number {
  // Liveness outranks attention. A row nobody can vouch for must never push a
  // run that is genuinely working further down a panel about right now, however
  // long it has been parked — that ordering is precisely how four approvals
  // from July would sit at the top of the list.
  const live = Number(right.liveness === "live") - Number(left.liveness === "live")
  if (live !== 0) return live
  const attention = Number(Boolean(right.needsAttention)) - Number(Boolean(left.needsAttention))
  if (attention !== 0) return attention
  const elapsed = (right.elapsedMs ?? -1) - (left.elapsedMs ?? -1)
  if (elapsed !== 0) return elapsed
  return left.runId.localeCompare(right.runId)
}

function resolveStaleAfterMs(staleAfterMs: number | undefined): number {
  return typeof staleAfterMs === "number" && Number.isFinite(staleAfterMs) && staleAfterMs >= 0
    ? staleAfterMs
    : CODEVALANCHE_RUNNING_WORK_STALE_AFTER_MS
}

function countLiveness(
  items: readonly CodevalancheRunningWorkItem[],
): { live: number; stale: number } {
  const live = items.filter((item) => item.liveness === "live").length
  return { live, stale: items.length - live }
}

function resolveLiveness(
  runId: string,
  lastTs: string,
  input: { nowMs: number; staleAfterMs: number; isWorkerActive?: (runId: string) => boolean },
): {
  liveness: CodevalancheRunningWorkLiveness
  lastEventAgeMs: number | null
  rescuedByWorkerLease: boolean
} {
  const lastMs = lastTs ? Date.parse(lastTs) : Number.NaN
  const lastEventAgeMs = Number.isFinite(lastMs) ? Math.max(0, input.nowMs - lastMs) : null
  if (lastEventAgeMs !== null && lastEventAgeMs <= input.staleAfterMs) {
    return { liveness: "live", lastEventAgeMs, rescuedByWorkerLease: false }
  }
  // The lease is consulted only here, and only about a run whose own tail has
  // already failed. `isRunWorkerActive` folds "cannot tell" into true because
  // its usual callers are deciding whether mutating is safe; the fold is right
  // here too, since an unreadable lease is not evidence that a run is gone.
  if (input.isWorkerActive?.(runId) === true) {
    return { liveness: "live", lastEventAgeMs, rescuedByWorkerLease: true }
  }
  return { liveness: "stale", lastEventAgeMs, rescuedByWorkerLease: false }
}

function resolveAttention(
  projection: { pendingApproval: { approvalId: string } | null
    pendingRemoteApproval: { approvalId: string } | null
    pendingUserQuestion?: { requestId: string; status: string } | null
  },
): { kind: CodevalancheRunningWorkAttention | null; id: string | null } {
  if (projection.pendingApproval) {
    return { kind: "approval", id: projection.pendingApproval.approvalId }
  }
  if (projection.pendingRemoteApproval) {
    return { kind: "approval", id: projection.pendingRemoteApproval.approvalId }
  }
  // Only a question that is still WAITING parks the run. The projection keeps
  // an answered request around so the transcript can show what was asked, and
  // announcing that as "needs you" would send the reader to a card that has
  // already been filled in.
  if (projection.pendingUserQuestion && projection.pendingUserQuestion.status === "waiting") {
    return { kind: "question", id: projection.pendingUserQuestion.requestId }
  }
  // `external_diff_ready` is NOT attention. It used to publish the diff's
  // `external_diff_<toolCallId>` as an `attentionId`, and that id named no
  // approval in the ledger: `POST .../approve` answered it
  // `codevalanche_agent_approval_not_pending` (D19, run_5_9377adce,
  // 2026-09-13). There has been nothing to approve since the sandbox review
  // flow was removed in `0de444e14` — an external agent turn writes the
  // workspace directly and the user decides afterwards on the changed-files
  // card. A settled turn now records its diff and finishes, so it leaves this
  // surface entirely; one that is still here was interrupted before it
  // settled, and the row's job is to keep it reachable, not to send a user to
  // a decision no door can take.
  return { kind: null, id: null }
}

function resolveCurrentStepTitle(
  projection: { agentPlan: { steps: readonly { id: string; title: string }[]; currentStepId: string | null } | null },
): string | null {
  const plan = projection.agentPlan
  if (!plan || !plan.currentStepId) return null
  return plan.steps.find((step) => step.id === plan.currentStepId)?.title?.trim() || null
}

/**
 * The child stream re-emits one envelope per child per change, so counting the
 * raw stream counts steps, not agents. The last envelope for a child is its
 * state — the same rule the Subagents panel applies.
 */
function collectLatestChildActivities<T extends { childId: string; status: string }>(
  activities: readonly T[],
): T[] {
  const latest = new Map<string, T>()
  for (const activity of activities) latest.set(activity.childId, activity)
  return [...latest.values()]
}

function readWorkspaceRootFromRef(rootRef: string | null): string | null {
  if (!rootRef) return null
  const local = rootRef.startsWith("local:") ? rootRef.slice("local:".length) : rootRef
  return local.trim() || null
}
