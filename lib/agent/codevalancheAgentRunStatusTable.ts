import type { CodevalancheAgentRunStatus } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunStatusOutcome } from "./codevalancheAgentRunStatusOutcomeTypes.ts"
import type { CodevalancheAgentStudioProjection, CodevalancheAgentStudioProjectionStatus } from "./codevalancheAgentStudioProjection.ts"

/**
 * THE ONE TABLE OF WHAT A RUN STATUS MEANS (owner decision, 9 Oct 2026).
 *
 * "Is this run live?" used to be answered by seven or more lists, each with its
 * own members: the Studio's live rule, the Running panel's list, the follow's
 * terminal set, the reattachment's settled and adoption sets, the timeline's
 * live set, the companion's mood switch, the queue's terminal sets. They
 * disagreed about `interrupted` and `external_diff_*`, and a new status needed
 * about seven edits, any one of which could be forgotten.
 *
 * Now a status has ONE row here, and every reader asks the row the question it
 * actually has. The questions are different on purpose -- "does it hold the
 * turn" is not "has it ended for the conversation" -- so they are separate
 * columns, not one boolean read seven ways.
 *
 * Both vocabularies are rows: the reduced kernel state's
 * (`CodevalancheAgentRunStatus`) and the Studio projection's
 * (`CodevalancheAgentStudioProjectionStatus`). They share eight spellings and
 * mean the same thing by them; `waiting_approval` exists only in the kernel,
 * and `running_external_agent`, `waiting_remote_approval` and
 * `external_diff_*` only in the projection. The `satisfies` below makes a
 * status that is added to either union without a row a compile error, and a
 * row for a status neither union has one too.
 *
 * Pure data, no runtime imports: the Studio, the server and the companion all
 * read it, and a mounted test can compile it on its own.
 */
export type CodevalancheAgentRunTableStatus = CodevalancheAgentStudioProjectionStatus | CodevalancheAgentRunStatus

export type { CodevalancheAgentRunStatusOutcome } from "./codevalancheAgentRunStatusOutcomeTypes.ts"

export type CodevalancheAgentRunStatusCapabilities = Readonly<{
  /** The run has begun. Only `idle` has not. */
  started: boolean
  /**
   * The run holds its conversation's turn: the composer reads "working", the
   * Studio keeps reading the run, a goal's Pause or Stop has to stop it first,
   * and the conversation's live run id is this one. A run being stopped still
   * holds it until it is stopped.
   */
  occupiesTurn: boolean
  /**
   * The run can still do more work or ask for something new -- an approval, an
   * answer, a site in the built-in browser. A run whose Stop has landed cannot,
   * though it still holds the turn until it ends.
   */
  mayStillAct: boolean
  /**
   * A NEW Stop would be taken: the run has begun, is not over on the server,
   * and no Stop has landed yet (the journal refuses a second cancel request).
   * Each surface may still decide not to draw the button.
   */
  acceptsStop: boolean
  /** A Stop reached the run: it is being stopped, or it was. */
  stopLanded: boolean
  /** Alive, held at a gate only a person opens: an approval or a question. */
  awaitsPersonGate: boolean
  /** Cut off; nothing moves until the person picks Continue, Verify, Repeat or End. */
  awaitsRecoveryChoice: boolean
  /**
   * Over as far as the conversation is concerned: the conversation stops
   * following it, its turn is settled, and the composer is free. Not always
   * terminal on the server -- see `external_diff_*` and `interrupted`.
   */
  endedForConversation: boolean
  /**
   * The server's copy of the turn replaces the conversation's streamed copy
   * (the "adopt, never append" rule). An interrupted turn is not adopted: it
   * waits for the person's choice and is written as it ended.
   */
  hasResultToAdopt: boolean
  /**
   * The run's end is recorded: the server will not move it again on its own,
   * and the turn it writes at its end can be read. The kernel's three end
   * statuses, and `external_diff_decided`, which the projection shows for a
   * finished run that changed files.
   */
  terminal: boolean
  /** The Running panel lists it: work is going on, or a person has to act. */
  listedAsRunningWork: boolean
  /** How the turn ended; null while it has not ended for the conversation. */
  outcome: CodevalancheAgentRunStatusOutcome | null
}>

export type CodevalancheAgentRunStatusCapability = Exclude<keyof CodevalancheAgentRunStatusCapabilities, "outcome">

type Row = CodevalancheAgentRunStatusCapabilities

const NOTHING: Row = {
  started: false,
  occupiesTurn: false,
  mayStillAct: false,
  acceptsStop: false,
  stopLanded: false,
  awaitsPersonGate: false,
  awaitsRecoveryChoice: false,
  endedForConversation: false,
  hasResultToAdopt: false,
  terminal: false,
  listedAsRunningWork: false,
  outcome: null,
}

/** Working, or held at a gate it will go on from: the turn is the run's. */
const AT_WORK: Row = {
  ...NOTHING,
  started: true,
  occupiesTurn: true,
  mayStillAct: true,
  acceptsStop: true,
  listedAsRunningWork: true,
}

const AT_A_GATE: Row = { ...AT_WORK, awaitsPersonGate: true }

/** Over on the server: nothing moves it again, its turn is written and adopted. */
const OVER: Row = {
  ...NOTHING,
  started: true,
  endedForConversation: true,
  hasResultToAdopt: true,
  terminal: true,
}

const CODEVALANCHE_AGENT_RUN_STATUS_TABLE = {
  idle: NOTHING,
  running: AT_WORK,
  running_external_agent: AT_WORK,
  /** Kernel only: a local approval (the projection shows it as `running` with a `pendingApproval`). */
  waiting_approval: AT_A_GATE,
  waiting_remote_approval: AT_A_GATE,
  waiting_user_input: AT_A_GATE,
  cancel_requested: {
    ...NOTHING,
    started: true,
    occupiesTurn: true,
    stopLanded: true,
    listedAsRunningWork: true,
  },
  /**
   * The app lost the run (it quit or crashed under it). Nothing works on it
   * and it does not hold the composer, but it is not over: it waits for the
   * person's choice on its row, a Stop still ends it, and the Running panel
   * keeps it in view so it cannot become a run nobody can reach.
   */
  interrupted: {
    ...NOTHING,
    started: true,
    acceptsStop: true,
    awaitsRecoveryChoice: true,
    endedForConversation: true,
    listedAsRunningWork: true,
    outcome: "interrupted",
  },
  /**
   * A native harness's turn that changed files never projects `finished`
   * (Lot fidelity F-C): its tool resolved with the diff of what it already
   * wrote, and the server records that diff as applied and then finishes the
   * run, in that order and in the same call
   * (`finishExternalAgentConversationIfSettled`, `_runtimeQuota.ts`; the
   * projection reads a recorded decision before `finished`).
   * `external_diff_ready` is the moment between the tool and the record -- the
   * server has not finished the run yet, so a Stop is still taken and the
   * Running panel still lists it -- and `external_diff_decided` is a finished
   * run that changed files. Nobody is asked anything at either: the review is
   * the changed-files card, after the write.
   */
  external_diff_ready: {
    ...NOTHING,
    started: true,
    acceptsStop: true,
    endedForConversation: true,
    hasResultToAdopt: true,
    listedAsRunningWork: true,
    outcome: "succeeded",
  },
  external_diff_decided: { ...OVER, outcome: "succeeded" },
  finished: { ...OVER, outcome: "succeeded" },
  failed: { ...OVER, outcome: "failed" },
  cancelled: { ...OVER, stopLanded: true, outcome: "stopped" },
} as const satisfies Record<CodevalancheAgentRunTableStatus, Row>

/** Every status the table knows, in table order. */
export const CODEVALANCHE_AGENT_RUN_TABLE_STATUSES = Object.freeze(
  Object.keys(CODEVALANCHE_AGENT_RUN_STATUS_TABLE) as CodevalancheAgentRunTableStatus[],
)

/** A native journal snapshot owns the run lifecycle; the projected status still presents its diff and cards. */
export function readCodevalancheAgentStudioLifecycleStatus(
  projection: Pick<CodevalancheAgentStudioProjection, "status" | "nativeRunStatus"> | null | undefined,
): CodevalancheAgentRunTableStatus | undefined {
  return projection?.nativeRunStatus ?? projection?.status
}

/**
 * P09 (execuția 36): the status a screen DRAWS for a run -- the live row, the
 * recovery card, the folder line, the spoken announcement, the context meter.
 *
 * The engine's verdict (`nativeRunStatus`) owns the run's lifecycle: once it
 * says the run was stopped, failed, finished, was cut off (`interrupted`) or is
 * being stopped (`cancel_requested`), that is what the screen shows, whatever
 * the projection's own `status` still says ("Canceling 0s" under a run the
 * engine had already called cancelled, COR-Y). While the engine says the run is
 * at work, the projection's `status` presents that moment in the Studio's own
 * words -- a remote approval, an external agent, a diff that is ready, the
 * "Canceling" of a Stop just pressed -- but never an end, a cut-off or an idle
 * the engine has not recorded. A projection without an engine reading (an older
 * engine, a run not bound to a native journal) shows its own `status`.
 *
 * `waiting_approval` exists only in the engine: the projection shows a local
 * approval as `running` with its `pendingApproval` card, so the screen does too.
 */
export function readCodevalancheAgentStudioDisplayStatus(
  projection: Pick<CodevalancheAgentStudioProjection, "status" | "nativeRunStatus"> | null | undefined,
): CodevalancheAgentStudioProjectionStatus | undefined {
  if (!projection) return undefined
  const native = projection.nativeRunStatus
  if (!native) return projection.status
  if (hasCodevalancheAgentRunStatusCapability(native, "mayStillAct")) {
    const shown = projection.status
    const claimsLifecycle = shown === "idle" || shown === "interrupted" || hasCodevalancheAgentRunStatusCapability(shown, "terminal")
    if (!claimsLifecycle) return shown
  }
  return projectNativeRunStatus(native)
}

export function projectNativeRunStatus(native: NonNullable<CodevalancheAgentStudioProjection["nativeRunStatus"]>): CodevalancheAgentStudioProjectionStatus {
  return native === "waiting_approval" ? "running" : native
}

/**
 * The row for a status, or null for a value no row names (an empty string, a
 * status from a newer build). Callers decide what an unknown status means for
 * THEIR question; `hasCodevalancheAgentRunStatusCapability` answers false.
 */
export function readCodevalancheAgentRunStatusCapabilities(
  status: string | null | undefined,
): CodevalancheAgentRunStatusCapabilities | null {
  if (typeof status !== "string") return null
  return Object.hasOwn(CODEVALANCHE_AGENT_RUN_STATUS_TABLE, status)
    ? CODEVALANCHE_AGENT_RUN_STATUS_TABLE[status as CodevalancheAgentRunTableStatus]
    : null
}

/** One capability of one status; false for a status no row names. */
export function hasCodevalancheAgentRunStatusCapability(
  status: string | null | undefined,
  capability: CodevalancheAgentRunStatusCapability,
): boolean {
  return readCodevalancheAgentRunStatusCapabilities(status)?.[capability] === true
}

/** The run that owns live transcript evidence, including the first native admission receipt. */
export function resolveCodevalancheLiveStepsRunId(
  projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status" | "nativeRunStatus"> | null,
  admittedRunId: string | null = null,
): string | null {
  if (projection?.runId && hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(projection), "mayStillAct")) {
    return projection.runId
  }
  return projection?.runId === admittedRunId ? null : admittedRunId
}

/** How the turn ended, or null when it has not ended for the conversation (or the status is unknown). */
export function readCodevalancheAgentRunStatusOutcome(
  status: string | null | undefined,
): CodevalancheAgentRunStatusOutcome | null {
  return readCodevalancheAgentRunStatusCapabilities(status)?.outcome ?? null
}
