/** Human-facing projections of existing project state; never execution authority. */
import type { OwnerStartPlan } from "../generated/contracts/workspace-routes/owner-approvals.ts"
import type { ProjectsTaskRecord, ProjectsTaskState, ProjectsTaskChangedFile, ProjectsTaskCheck } from "./codevalancheProjectsTaskRecord.ts"
import type { ProjectsCoordinatorSummary } from "./codevalancheProjectsCoordinatorSummary.ts"
import type { ProjectsAttentionItemView } from "./codevalancheProjectsAttentionView.ts"

type ProjectsOverviewSource = { id: string; label: string; conversationId?: string; path?: string }
export type ProjectsOverviewTask = {
  assignmentId: string; assignmentRevision: number; taskRevision: number | null
  originOperationId?: string
  threadId: string; conversationId: string; title: string; state: ProjectsTaskState | "unknown"
  criterion: string; summary: string | null; roundCount: number | null; automaticReopenCount: number | null
  changedFiles: ProjectsTaskChangedFile[]; checks: ProjectsTaskCheck[]; unread: boolean | null; updatedAt: string | null
  activeAssignment: boolean; stale: boolean; owner: { threadId: string; conversationId: string }
  reopenedBy: ProjectsTaskRecord["reopenedBy"] | null; acceptedBy: ProjectsTaskRecord["acceptedBy"] | null
  stoppedBy: ProjectsTaskRecord["stoppedBy"] | null; reopenNote: string | null
  pendingHumanDecision: ProjectsTaskRecord["pendingHumanDecision"] | null
  modelId: string | null; modelLabel: string | null; providerId: string | null; effort: string | null; fastMode: boolean | null
  agentName?: string | null
  options: { key: string; selection: "explicit" | "native_default"; value?: string | number | boolean }[]
  attentionItems: ProjectsAttentionItemView[]; nativeWorking: boolean | null
  nativeError: { outcome: "failed" | "cancelled" | "interrupted" | "lost"; reason: string | null
    /** Missions: the app closed while it worked and did not start it again: why, when that turn ended, and whether its own copy is on the disk now. */
    code?: "app_closed_twice" | "app_closed_long_turn" | "app_closed"; atMs?: number | null; copyThere?: boolean } | null
  /** P15, same shape and meaning as on the thread: present only when this worker's message ran out of automatic retries. */
  stalled?: ProjectsOverviewThread["stalled"]
  /** Missions: the task the coordinator gave, as it gave it (shown as "Task from the Coordinator"). */
  instructions?: string | null
  /** Missions: the agent's own checkout; null or absent when it works in the project folder. */
  worktreePath?: string | null
  worktreeSource?: {
    mode: "commit" | "local"
    repository: string
    branch: string | null
    commit: string
    hasLocalChanges: boolean
    skippedLinks?: { count: number; paths: string[] }
  }
  /** G4: facts at checkout creation; unknown counts stay null. No permission gate. */
  remote?: { branch?: string | null; upstream?: string | null; ahead?: number | null; behind?: number | null; fetch?: string; localSha?: string | null; remoteSha?: string | null }
  environmentNotices?: ("submodules_missing" | "lfs_missing")[]
  /** Missions: stopped because the owner turned the coordinator off while it worked. */
  stoppedWithCoordinator?: true
  stopping?: true
  /** F04: it was asked to stop and has not confirmed it for too long. */
  stopUnconfirmed?: true
  /** F04: another agent takes over its work (`by`: the new one, once it started); on the new one, whose work it does. */
  takeover?: { state: "stopping" | "started" | "failed"; by: string | null }
  takesOver?: { agentId: string; title: string | null }
  /** F02: what its own copy was made from. */
  copyBase?: { branch: string | null; commit: string }
  /** F04: why its latest turn started, as written down then; absent when nobody recorded it. */
  started?: { why: string; atMs: number | null }
  /** F01-10: the attempt its state speaks of, once it ended; absent while it works and when the failure is not of that attempt. */
  lastRunId?: string
  /** F03: the rows of its chat that hold the owner's own note from the project; `mixed`: the Coordinator's words went with it. */
  /** Only historically attested links. A delivered row takes precedence over the worker's turn. */
  requestOrigins?: { row?: string; run?: string; requestId: string }[]
  ownerWords?: { row: string; run: string | null; mixed: boolean }[]
  /** Missions: who ended this done agent (its close, or the owner's "Accept as is"); absent when it finished by itself. */
  closedBy?: "coordinator" | "owner"
  /** Missions: paused at its provider's usage limit; it goes on by itself when the limit resets. */
  waitingForLimit?: true
  /** Stopped by the project's pause; it starts again when the project resumes. */
  pausedWithProject?: true
  /** n10 H3.4: its current turn runs without a snapshot (no Undo); `snapshotReason` is a machine code, not copy. */
  snapshot?: "none"
  snapshotReason?: string
  /** Missions: the agents that wrote the same files in the project folder, until those are committed. */
  sharedFiles?: { agentId: string; title: string; files: string[] }[]
  /** n10 F4: files its last turn read that look like instructions for it (a signal only; `path` "(its answer)" is its own answer). */
  injectionSignals?: { path: string; rule: string }[]
  /** Missions: the coordinator's merge of this verified agent (owner decision 11 Nov 2026), local, never pushed. */
  /** `version`: what the card shows, sent back with the owner's choice. `conflictWith`: the agents of the team it is in conflict with. */
  merge?: { teamSize?: number; teamRevision?: string; version?: string; conflictWith?: { assignmentId: string; title: string | null }[]; state: "ready" | "delivered" | "declined" | "none" | "merged" | "waiting" | "held" | "undone" | "conflict" | "owner" | "resolving" | "failed"; branch?: string; target?: string; files?: string[]; reason?: string | null; note?: string | null; atMs?: number
    diffs?: { path: string; text: string; remaining: number; unavailable: boolean }[]
    /** n10 S1: the held files with why each is held, and the hash the owner's choice is bound to. */
    held?: { path: string; why: string }[]; heldHash?: string
    /** The held files are not the ones the work's check left. */
    heldChanged?: true
    /** A hold: how many files the agent changed in all (the held ones among them); absent on an older hold. */
    changed?: number | null
    /** n10 S1 (K5.6): whether "Undo merge" is offered now, and why not. */
    undo?: { offered: boolean; reason?: string } }
  /** Missions: the coordinator's last check of this agent (passed, failed → round N, unable). */
  check?: { outcome: "passed" | "failed" | "unable"; note: string | null; tests: number | null; round: number; atMs?: number
    /** n10 D1 (K2): the verification dimension; `stale` once the agent worked after it, `passed_legacy` for a migrated check. */
    verification?: "passed" | "passed_legacy" | "stale" | "failed" | "unable"
    staleReason?: "new_turn" | "requirement_changed" | "candidate_changed" | "target_moved" | "file_changed" | string | null
    /** n10 D1/D2 (K6.11): the app's evidence for this check, shown next to the mark (U1b). */
    evidence?: ProjectsCheckEvidence | null
    /** Why the app's own check gave no answer, as a machine code. */
    reason?: string | null
    /** F10: it went back to its agent as often as it may by itself; the owner decides. */
    correctionsEnded?: boolean
    /** F10: the last check was an approved command the owner may run again, and whether it runs now. */
    canRepeat?: boolean; checking?: boolean
    /** Round 4: the app is checking a new candidate again right now (after "Merge again", the target moving on). */
    rerunning?: boolean }
  /** The files of work the owner accepted, as they were then. */
  acceptedFiles?: readonly { path: string; sha256?: string | null }[] | null
  /** n10 I1: why this queued agent waits (the Coordinator put it after others), and the agents it waits for. */
  queueReason?: "waiting_dependency" | "waiting_delivery" | "dependency_failed" | string | null
  after?: { assignmentId: string; title: string
    /** N34: how that agent stands now; sent only while this one is queued, and by newer apps. */
    state?: "ready" | "waiting" | "undelivered" | "failed" | string }[]
  /** RV2b on r4b: with `queueReason` "shared_folder_writer", the agents writing in the same folder now. */
  heldBy?: { assignmentId: string; title: string }[]
  /** Missions: the coordinator's steps for this agent, ticked by the agent as it finishes each (SPEC-SINCRONIZARE S2). */
  steps?: { text: string; done: boolean; /** Plan in chat 5.5: brought by a correction of the coordinator. */ new?: boolean }[]
  /**
   * Missions: where this agent stands for the owner, the groups the Coordinator answers from
   * (`views::owner_status`); the left bar's DECISIONS reads it (SPEC-DECISIONS, 14 Nov 2026).
   */
  /** n10 D2 (C-D2 0005): the agent this task verifies, when it is a verifier (a second model doing the same task). */
  verifierOf?: { threadId: string; title: string } | null
  /** F10: a check apart from its author was asked for this work and no model could make it. */
  noVerifier?: boolean
  /** The level its turns run with, and the owner's request it works for (absent: from before requests were recorded). */
  access?: "controlled" | "automatic" | "autonomous" | "readOnly" | string
  requestId?: string | null
  ownerStatus?: {
    group: "needs_owner" | "working" | "to_check" | "can_close" | "closed" | "deleted"
    ownerNeed: "stopped_answering" | "approval_or_answer" | "merge_conflict_choice" | "accept_or_send_back"
      | "merge_ready" | "merge_held" | "git_identity" | "merge_stuck" | "merge_failed" | null
  }
}
/** n10 K6.11: the evidence of an app-run check (D1), with the cross check's two results (D2). */
type ProjectsCheckEvidence = {
  kind: "command" | "recompute" | "cross" | "review" | "read"
  covers?: string | null; command?: string | null; exitCode?: number | null; endedAtMs?: number | null; outputTail?: string | null
  files?: { path: string; sha256?: string }[]; reportedResult?: string | null; observedOutput?: string | null
  candidateCommit?: string | null; targetSha?: string | null
  testChanges?: { removed: readonly string[]; disabled: readonly string[] }
  /** Touched protected paths, independent of which tests actually ran. */
  changedTests?: string[]
  tests?: { passed?: number; failed?: number; skipped?: number; cancelled?: number } | null
  /** F10: the agent that checked, and what a review of the finished version found. */
  verifier?: string | null; problems?: readonly string[]; review?: string | null
  candidateModel?: string | null; verifierModel?: string | null; candidateResult?: string | null; verifierResult?: string | null
  compare?: "exact" | "number"; tolerance?: number | null; sharedFolder?: boolean
  refusal?: "results_differ" | "not_a_number" | "result_missing" | "verifier_outdated" | null
}
type ProjectsOverviewThread = {
  threadId: string
  conversationId: string
  title: string
  status: string
  group: "needs_user" | "working" | "idle" | "resolved"
  modelLabel: string | null
  why: string | null
  effort: string | null
  fastMode: boolean
  parentThreadId?: string
  attentionCount: number
  /** Missions: the coordinator turn (run id) that started this thread; its answer shows the thread's card. */
  startedByRunId?: string | null
  /** P15: present only when this thread's work ran out of automatic retries; `reason` is a machine code, not copy. */
  stalled?: { operationId: string; reason: string; since: string }
}
/** One thread behind an answer: what had happened there then. No agent: a watched conversation, or the project itself.
 *  `messageId`: the answer in that thread the update was about; missing when it is not known. */
export type ProjectsExchange = { kind: "asked"; message: string; answers: string[] } | { kind: "from"; message: string } | { kind: "sent" }
type ProjectsAnswerSource = { projectMessage?: ProjectsExchange; agentId: string | null; conversationId: string | null; title: string | null; event: string | null; atMs: number; messageId?: string | null }
/** F02: the plan the owner asked to see before anything starts; `after` names other parts, or agents that exist. */
export type ProjectsStartPlanAfter = OwnerStartPlan["parts"][number]["after"][number]
/** `chosen`: what the owner pressed Start on, once they did; a window opened later finishes the start with the same. */
export type ProjectsStartPlan = OwnerStartPlan
export type ProjectsStartPlanOptions = { agents: { agentId: string; title: string }[]; models: { model: string; name: string; tool: string | null; efforts: string[] | null }[] }
/** What an agent received at its start (`missions.start_memory`), or what the next one would (no `model`). */
export type ProjectsReceivedAtStart = {
  text: string | null; atMs?: number | null; bytes?: number | null
  parts: { kind: "instructions" | "rules" | "index" | "log"; version: string; bytes: number; limit: number | null; included: number; total: number; cut: boolean; omitted: string[]
    /** Entries that never go to an agent, with the start of the newest; absent in what an earlier version of the app kept. */
    withheld?: number; withheldShown?: string[] }[] | null
  /** The parts the owner changed since; null: nobody knows. */
  older?: string[] | null
  /** Who still has an earlier version; `working`: a turn runs now, so it can take the current one; `known` false: nobody knows which it has. */
  earlier?: { agentId: string; conversationId: string; title: string; working: boolean; known?: boolean }[]
  /** The memory files no agent receives. */
  documents?: string[]
  model?: { requested: string | null; source: "agent" | "project" | "coordinator" | null; effort: string | null; confirmed: string | null }
  folders?: string[] | null; permission?: string | null; readOnly?: boolean
}
export type ProjectsOverviewView = {
  coordinatorConversationId: string
  lifecycle: string
  /** The owner put the whole project on pause: since when, what still runs, what starts again on Resume. */
  pause?: { atMs: number; coordinatorStopping?: boolean; running?: { agentId: string; why: "stopping" | "stop_unconfirmed" | "waits_for_you" | "started_by_you" }[]; resumes?: string[] } | null
  startPlan?: ProjectsStartPlan | null
  /** The owner stopped the Coordinator's latest reply: how many agents that stopped, and how many work on. */
  coordinatorStop?: { stopped: number; working: number } | null
  /** What each turn of the Coordinator was told about, as delivered: the threads its answer sums up. */
  answerSources?: { runId: string; sources: ProjectsAnswerSource[] }[] | null
  /** Coordinator instructions per owner request, counted by recipient. Never an acknowledgement of file changes. */
  messageReceipts?: { requestId: string; received: number; total: number
    recipients: { agentId: string; state: "received" | "queued" | "unconfirmed" | "failed" }[] }[]
  /** Missions: when the mission ended by itself (nothing was left); absent or null while open. */
  finishedAt?: string | null
  /** Missions: false when the agents work only in the chat, in no folder. */
  localAccess?: boolean
  threads: ProjectsOverviewThread[]
  tasks?: ProjectsOverviewTask[]
  summary?: ProjectsCoordinatorSummary
  rules?: readonly string[] | null
  sources?: ProjectsOverviewSource[]
  ownerInputs?: { runId: string; conversationId: string }[]
  /** The coordinator's corrections of its own earlier words (`missions_correct`): struck through in its chat. */
  corrections?: { wrong: string; correction: string; atMs: number; messageAt?: string | null }[]
  /** n10 U1a.2 (g), (l): the project's notices the owner has not closed (S2 writes them). */
  ownerNotices?: ProjectsOwnerNotice[]
  /** n10 E2: the Coordinator's questions to the owner (`missions_ask_owner`); open ones are cards in DECISIONS. */
  ownerQuestions?: ProjectsOwnerQuestion[]
  /** B3 (5 Dec 2026): every decision waiting on the owner, with its own id, author, destination, actions and outcome; `open` is the count. */
  ownerDecisions?: ProjectsOwnerDecisions
  /** B5 + completion 3: the result next to the Coordinator's conclusion (no `goal` needed), per attempt, proofs pinned to versions. */
  missionResult?: ProjectsMissionResult | null
  /** §5b.7: what changed since the owner last read (asked with `visit=1`). */
  visit?: ProjectsVisit | null
  /** The changes could not be worked out: `visit` is null and says nothing. */
  visitUnavailable?: boolean
  /** n10 U1b.2 (A1, 15 Nov): check commands waiting for the owner's yes, only when the Coordinator is on "ask" (C-D1). */
  checkRequests?: ProjectsCheckRequest[]
  /** n10 I3 (A4): scheduled tasks the Coordinator proposes; an open one is a card in DECISIONS. */
  routineProposals?: ProjectsRoutineProposal[]
  /** n10 A1a: the database's update waits (no safety copy could be made); the app runs on as it is. */
  storeNotice?: { textKey: string; schemaVersion: number; heldVersions: number[]; freeBytes: number | null; neededBytes: number | null } | null
}
/** n10 I3.1: a proposed scheduled task; `schedule` is the existing automation engine's own trigger form. */
export type ProjectsRoutineProposal = { requestId: string; title: string; prompt: string
  schedule: { preset: "hourly" | "daily" | "weekdays" | "weekly" | string; time?: string; weekday?: number }
  state: "open" | "accepted" | "declined" | string; atMs?: number }
/** One check command the Coordinator wants to run, as C-D1 keeps it until the owner answers. */
/** RV5-U2-p2 N1: the engine's `proposedProtectedPaths` is not read; after T1 the card shows none and "Da" sends none. */
export type ProjectsCheckRequest = { id: string; command: string; cwd?: string | null; agentId?: string | null; atMs?: number
  /** C-2 G3b-F1: "setup" for the project's setup command (it runs in each new copy); absent for a check command. */
  kind?: "setup" | string }
/** n10 E2.1-E2.3: one question, 2-4 options each with what happens, the recommended one by index; final once answered or dismissed. */
export type ProjectsOwnerQuestion = { requestId: string; question: string; options: { label: string; consequence: string }[]; recommended: number
  state: "open" | "answered" | "dismissed"; chosen?: number | null; atMs?: number
  /** B3: the owner's own words, when they answered without choosing an option. */
  freeAnswer?: string | null
  /** A message to another project that waits for the owner: the options are the app's own (once, always, no), in this order. */
  projectMessage?: { project: string; message: string } }
/** B3 (contract INTERFATA-B-C.md §1): one decision's trace. Answer a worker's request through its native request, then `decision_outcome`. */
export type ProjectsOwnerDecision = {
  decisionId: string
  revision: number
  kind: "worker_approval" | "worker_question" | "coordinator_question"
  author: { kind: "worker"; agentId: string; title: string } | { kind: "coordinator" }
  destination: { conversationId: string; runId: string | null; agentId: string | null }
  requestRef: string
  summary: string
  actions: string[]
  /** COR-Z: `withdrawn` (its CLI settled it itself) and `expired` (its time ran out) ended with no answer from anyone. */
  state: "open" | "resolved" | "stopped" | "replaced" | "withdrawn" | "expired"
  outcome: null | { action: "approved" | "denied" | "option" | "free" | "dismissed" | "answered_in_conversation" | "stopped" | "replaced" | "withdrawn" | "expired"
    option?: number; text?: string | null; windowId?: string | null; atMs: number | null }
  createdAtMs: number
  endedAtMs: number | null
}
export type ProjectsOwnerDecisions = { open: number; items: ProjectsOwnerDecision[] }
/** Completion 3: what justified a verified result; `now` says whether each resource is still that version. */
type ProjectsResultProof = { agentId: string; attempt: number | null; runId: string | null; checkId: number; kind: string | null
  candidateCommit: string | null; testChanges?: ProjectsCheckEvidence["testChanges"]
  resources: { path: string; sha256: string | null; now: "same" | "changed" | "missing" | "unknown" }[]
  /** Execuție 36: the content identity of this verification (sha256 over check id, paths and hashes). */
  fingerprint?: string }
type ProjectsWorkerResultStatus = "verified" | "reported" | "stopped" | "waiting" | "working" | "failed"
type ProjectsMissionResult = {
  conclusion: { text: string; at: string } | null
  counts: Record<ProjectsWorkerResultStatus, number>
  workers: { agentId: string; title: string; conversationId: string; attempt: number; runId: string | null; status: ProjectsWorkerResultStatus
    proof: ProjectsResultProof | null
    previous: { attempt: number; runId: string; status: "verified" | "reported" | "stopped" | "failed"; proof: ProjectsResultProof | null }[] }[]
  /** Plan in chat 5.4: when the mission's work began and last ended (turn ledger); absent on an older engine. */
  work?: { startedAtMs: number | null; endedAtMs: number | null; workedMs?: number | null } | null
}
type ProjectsVisitChange = { identity: string; kind: "decision" | "blocked" | "verified" | "working" | "reported" | "stopped" | "resolved"; state?: Record<string, unknown>; recovered?: boolean; failedRunId?: string | null
  /** A decision with a card of its own, not among `ownerDecisions`. */
  asks?: "check" | "merge" | "action" | "routine"; conversationId?: string
  decisionId?: string; author?: ProjectsOwnerDecision["author"]; summary?: string; outcome?: ProjectsOwnerDecision["outcome"]
  agentId?: string; title?: string; attempt?: number; status?: ProjectsWorkerResultStatus; checkId?: number; fingerprint?: string | null; versionChanged?: boolean; previousVersion?: boolean }
type ProjectsVisit = { since: { atMs: number } | null; changes: ProjectsVisitChange[] }
/** One notice: `kind` names it; the other fields are what its sentence uses. */
export type ProjectsOwnerNotice = { seq: number; kind: string; atMs: number; textKey?: string; harnessId?: string; coordinatorHarnessId?: string
  requestedMode?: string; grantedMode?: string; mode?: string; reason?: string
  /** A budget line that no longer holds: another budget or period since, or a newer line. */
  past?: boolean
  /** n10 I2: `budget.reached_80` / `budget.reached_100`; tokens, or points of the plan's % for `planPercent`. */
  budgetKind?: "tokens" | "planPercent"; used?: number; limit?: number; estimatedRuns?: number }
export type { ProjectsLibraryView } from "../generated/contracts/workspace-routes/project-reads.ts"
/**
 * What one Projects conversation produced or points at, for the chips above its composer (owner, 30 Oct 2026, "like claude.ai").
 * A pull request's `state` and `branch` are null when the forge could not be asked: the chip then shows only what is known.
 */
export type ProjectsAgentLinkPullRequest = { kind: "pull_request"; id: string; number: number; repository: string; url: string
  title: string | null; branch: string | null; state: "open" | "draft" | "merged" | "closed" | null; updatedAt: string }
export type ProjectsAgentLinkFile = { kind: "file"; id: string; label: string; path?: string; href: string; updatedAt: string }
export type ProjectsAgentLinksView = { conversationId: string; items: (ProjectsAgentLinkPullRequest | ProjectsAgentLinkFile)[] }
type ProjectsUsageTotals = {
  totalTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  cacheHitRate: number | null
  /** Input without either cache part, and what counts as new work (input less the re-reads, plus output). */
  inputNewTokens?: number | null; newTokens?: number | null; turns?: number
}
/** One model's tokens; `regularInputTokens` is input without the cache subsets, so the four parts add up to the total. */
export type ProjectsUsageModel = {
  /** Null: the runs whose model nobody named, so the models add up to the total. */
  modelId: string | null; modelLabel: string | null; totalTokens: number; regularInputTokens: number | null; outputTokens: number | null
  cacheReadTokens: number | null; cacheWriteTokens: number | null; threadCount: number
}
export type ProjectsUsageThread = ProjectsUsageTotals & {
  threadId: string; conversationId: string; title: string; modelLabel: string | null
  /** The model of its latest reported run, for a row that has no Projects target. */
  modelId: string | null
  coordinator: boolean; lastActivityAt: string | null
  /** An agent that checks another one's work. */
  verifier?: boolean
  /** Every model its reported runs used, latest first. */
  modelIds?: string[]
  /** This thread's part of the new tokens of what is shown, 0..1; null when nothing is reported. */
  share: number | null
}
export type ProjectsUsageView = ProjectsUsageTotals & {
  runCount: number
  unreportedRunCount: number
  reported: boolean
  cost: null
  threads: ProjectsUsageThread[]
  models: ProjectsUsageModel[]
  coordinatorShare: number | null
  /** The part of the agents that checked others' work; null when there was none. */
  verificationShare?: number | null
  /** Lines the coordinator's agents reported changing; null when none reported a count. */
  codeChanges: { additions: number; deletions: number } | null
  /** n10 I2: the owner's budget for this project; it announces at 80% and 100% and never stops anything. */
  budget?: ProjectsUsageBudget | null
  /** n10 I2: whether the plan's % can be read for a `planPercent` budget, its windows, or why not. */
  planPercent?: ProjectsUsagePlanPercent
  /** n10 I2: turns running now, and whether their tokens are already in the numbers above. */
  runningTurns?: number; runningTurnCounted?: boolean
  /** F09: the Coordinator's turns for several requests, beside a request's totals. */
  shared?: ProjectsUsageTotals | null
  /** F09: in the totals but in no row, because the conversation was deleted. */
  unlisted?: ProjectsUsageTotals | null
  /** F09: turns whose provider did not say what was re-read, so all of them counts as new. */
  wholeCountedTurns?: number
  /** False: no request of the owner is recorded yet. */
  requestKnown?: boolean
  planReadings?: (ProjectsUsagePlanWindow & { stale: boolean })[]
}
/** F09: each time one agent, or the Coordinator, worked, newest first. */
export type ProjectsTurnsView = {
  turns: { why: string | null; atMs: number | null; endedAtMs?: number | null; end?: string | null; updates?: number; files?: number | null; answered?: boolean; same?: boolean; newTokens: number | null }[]
  total: number; used: ProjectsUsageTotals; share: number | null; projectNewTokens: number; runCount: number; reportedRunCount: number
  /** How full an agent's conversation is, as its AI last reported it; absent when it did not. */
  context?: { used: number; window: number | null; percent: number | null; at: string | null }
}
export type ProjectsUsageBudget = { kind: "tokens" | "planPercent"; limit: number; window?: string | null; since: number
  used: number | null; percent: number | null
  /** Counted runs whose provider did not say what was re-read; 0 or absent: measured. */
  estimatedRuns?: number }
/** C-I1 (15 Nov): one plan window of a connection the project used, as the usage store last read it. */
export type ProjectsUsagePlanWindow = { id: string; connection: string; window: string; usedPercent: number
  /** How long the window lasts, when the plan says it (Codex names its windows "primary"/"secondary"). */
  windowMinutes?: number | null; observedAt?: string | null; resetsAt?: string | null }
/** `no_reading`: the plan reports a %, not read yet; `not_reported`: this project's AI reports none. */
export type ProjectsUsagePlanPercent = { available: true; windows: ProjectsUsagePlanWindow[] } | { available: false; reason: "not_reported" | "no_reading" | string }
