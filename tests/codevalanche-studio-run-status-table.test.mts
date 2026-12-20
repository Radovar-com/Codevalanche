/**
 * THE ONE RUN STATUS TABLE (owner decision, 9 Oct 2026).
 *
 * "Is this run live?" was answered by seven or more lists with different
 * members (`RAPORT-AUTO-INVESTIGATIE-20261009.md` §5): the Studio's live rule,
 * the Running panel's list, the follow's terminal set, the reattachment's
 * settled and adoption sets, the timeline's live set, the companion's switch,
 * the queue's terminal sets. `interrupted` and `external_diff_*` meant
 * different things in them, and a new status needed about seven edits.
 *
 * Now `lib/agent/codevalancheAgentRunStatusTable.ts` holds one row per status
 * and every reader asks it the question it has. These tests pin:
 *
 *  1. exhaustiveness -- every status either vocabulary can carry has a row,
 *     and the table has no row for a status neither has;
 *  2. the whole capability matrix, row by row;
 *  3. the relations between columns that make the rows coherent;
 *  4. each retired list against the reader that replaced it, status by status,
 *     with the few answers that changed named and justified.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_AGENT_RUN_TABLE_STATUSES,
  hasCodevalancheAgentRunStatusCapability,
  readCodevalancheAgentRunStatusCapabilities,
  readCodevalancheAgentRunStatusOutcome,
  type CodevalancheAgentRunStatusCapabilities,
  type CodevalancheAgentRunTableStatus,
} from "../lib/agent/codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentRunStatus } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentStudioProjectionStatus } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { isCodevalancheRunningWorkStatus, type CodevalancheRunningWorkItem } from "../lib/agent/codevalancheAgentRunningWork.ts"
import { mapCompanionRunStatus } from "../lib/companion/companionPetMood.ts"
import {
  isCodevalancheDesktopAgentProjectionAwaitingPerson,
  isCodevalancheDesktopAgentRunLiveStatus,
} from "../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import { canRequestGoalRunCancel } from "../app/studio/_components/containers/agentChatCommandAndRunHelpers.ts"
import {
  followAgentChatDesktopRunToTerminal,
  isAgentChatDesktopRunLiveStatus,
} from "../app/studio/_components/containers/agentChatDesktopRunFollow.ts"
import {
  planAgentChatDesktopRunAdoption,
  planAgentChatDesktopRunReattachment,
} from "../app/studio/_components/containers/agentChatDesktopRunReattachment.ts"
import { cancelCodevalancheDesktopAgentRun } from "../app/studio/_components/containers/agentChatDesktopRunCancel.ts"
import { planAgentChatWatchedRunAssistantEntryEnd } from "../app/studio/_components/containers/agentChatWatchedRunLive.ts"
import { isCodevalancheConversationRunLive } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { canStopCodevalancheRunningWorkItem } from "../app/studio/_components/codevalancheRunningWorkPresentation.ts"
import {
  isAgentChatRunHydrationTerminalStatus,
  selectAgentChatUnobservedTerminalRunToHydrate,
} from "../app/studio/_components/containers/agentChatInterruptedRunHydration.ts"
import { selectAgentChatStoppedRunToRead } from "../app/studio/_components/containers/agentChatSettledRunTranscriptRead.ts"
import { buildAgentChatStoppedTurnAssistantEntryId } from "../app/studio/_components/containers/agentChatRunLifecycleEntries.ts"
import { buildCodevalancheInterruptedRunReport } from "../lib/codevalanche/recovery/interruptedRunReport.ts"

const TABLE_SOURCE = "lib/agent/codevalancheAgentRunStatusTable.ts"
const GENERATED_RUN_STATUS_SOURCE = "lib/generated/contracts/agent-message/index.ts"

/** The members of a string-literal union type alias, read from its source. */
function readUnionMembers(file: string, typeName: string): string[] {
  const source = fs.readFileSync(file, "utf8")
  const match = new RegExp(`export type ${typeName} =([\\s\\S]*?)\\n(?:\\s*\\n|export |/\\*\\*|type )`, "u").exec(source)
  assert.ok(match, `${typeName} must stay a string-literal union in ${file}`)
  const members = [...match[1]!.matchAll(/\|\s*"([a-z_]+)"/gu)].map((member) => member[1]!)
  assert.ok(members.length > 0, `${typeName} has members`)
  return members
}

const ALL = [...CODEVALANCHE_AGENT_RUN_TABLE_STATUSES]
/** Every status, plus what a reader can be handed that no row names. */
const PROBES: ReadonlyArray<string | null | undefined> = [...ALL, "", "  ", "paused_by_a_future_build", null, undefined]

test("every status either vocabulary can carry has exactly one row, and no row names anything else", () => {
  const projection = readUnionMembers(GENERATED_RUN_STATUS_SOURCE, "CodevalancheAgentStudioProjectionStatus") // P04: generated from Rust StudioStatus
  const kernel = readUnionMembers(GENERATED_RUN_STATUS_SOURCE, "CodevalancheAgentRunStatus")
  const known = new Set([...projection, ...kernel])
  assert.deepEqual([...ALL].sort(), [...known].sort())
  assert.equal(new Set(ALL).size, ALL.length, "one row per status")
  for (const status of known) assert.ok(readCodevalancheAgentRunStatusCapabilities(status), `${status} has a row`)
  // The compile-time half: `satisfies Record<CodevalancheAgentRunTableStatus, Row>`
  // in the table makes a missing or extra row a type error. Kept honest here.
  assert.match(fs.readFileSync(TABLE_SOURCE, "utf8"), /\} as const satisfies Record<CodevalancheAgentRunTableStatus, Row>/u)
  assert.match(
    fs.readFileSync(TABLE_SOURCE, "utf8"),
    /export type CodevalancheAgentRunTableStatus = CodevalancheAgentStudioProjectionStatus \| CodevalancheAgentRunStatus/u,
    "the table's key is the union of both vocabularies",
  )
})

/** Both vocabularies are table keys: this line stops compiling if either union gains a member the key lacks. */
export const BOTH_VOCABULARIES_ARE_KEYS: ReadonlyArray<CodevalancheAgentRunTableStatus> =
  [] as Array<CodevalancheAgentStudioProjectionStatus | CodevalancheAgentRunStatus>

test("the table is pure data: type-only imports, so any test can compile it alone", () => {
  const source = fs.readFileSync(TABLE_SOURCE, "utf8")
  const imports = [...source.matchAll(/^import\b.*$/gmu)].map((line) => line[0])
  assert.ok(imports.length > 0)
  for (const line of imports) assert.match(line, /^import type /u, line)
})

test("an unknown status has no row and no capability", () => {
  for (const status of ["", "  ", "paused_by_a_future_build", null, undefined, "constructor", "toString", "__proto__"]) {
    assert.equal(readCodevalancheAgentRunStatusCapabilities(status), null, String(status))
    assert.equal(readCodevalancheAgentRunStatusOutcome(status), null, String(status))
    assert.equal(hasCodevalancheAgentRunStatusCapability(status, "terminal"), false, String(status))
    assert.equal(hasCodevalancheAgentRunStatusCapability(status, "occupiesTurn"), false, String(status))
  }
})

type Columns = [
  started: 0 | 1, occupiesTurn: 0 | 1, mayStillAct: 0 | 1, acceptsStop: 0 | 1, stopLanded: 0 | 1,
  awaitsPersonGate: 0 | 1, awaitsRecoveryChoice: 0 | 1, endedForConversation: 0 | 1, hasResultToAdopt: 0 | 1,
  terminal: 0 | 1, listedAsRunningWork: 0 | 1, outcome: CodevalancheAgentRunStatusCapabilities["outcome"],
]

/**
 * THE MATRIX. One line per status; a new status adds one row to the table and
 * one line here, and nothing else in the tree has to learn its name.
 */
const MATRIX: Record<CodevalancheAgentRunTableStatus, Columns> = {
  //                         strt turn act stop land gate chce endc adpt term list outcome
  idle:                     [0,   0,   0,  0,   0,   0,   0,   0,   0,   0,   0,   null],
  running:                  [1,   1,   1,  1,   0,   0,   0,   0,   0,   0,   1,   null],
  running_external_agent:   [1,   1,   1,  1,   0,   0,   0,   0,   0,   0,   1,   null],
  waiting_approval:         [1,   1,   1,  1,   0,   1,   0,   0,   0,   0,   1,   null],
  waiting_remote_approval:  [1,   1,   1,  1,   0,   1,   0,   0,   0,   0,   1,   null],
  waiting_user_input:       [1,   1,   1,  1,   0,   1,   0,   0,   0,   0,   1,   null],
  cancel_requested:         [1,   1,   0,  0,   1,   0,   0,   0,   0,   0,   1,   null],
  interrupted:              [1,   0,   0,  1,   0,   0,   1,   1,   0,   0,   1,   "interrupted"],
  external_diff_ready:      [1,   0,   0,  1,   0,   0,   0,   1,   1,   0,   1,   "succeeded"],
  external_diff_decided:    [1,   0,   0,  0,   0,   0,   0,   1,   1,   1,   0,   "succeeded"],
  finished:                 [1,   0,   0,  0,   0,   0,   0,   1,   1,   1,   0,   "succeeded"],
  failed:                   [1,   0,   0,  0,   0,   0,   0,   1,   1,   1,   0,   "failed"],
  cancelled:                [1,   0,   0,  0,   1,   0,   0,   1,   1,   1,   0,   "stopped"],
}

test("the capability matrix, status by status", () => {
  assert.deepEqual(Object.keys(MATRIX).sort(), [...ALL].sort())
  for (const status of ALL) {
    const [started, occupiesTurn, mayStillAct, acceptsStop, stopLanded, awaitsPersonGate, awaitsRecoveryChoice,
      endedForConversation, hasResultToAdopt, terminal, listedAsRunningWork, outcome] = MATRIX[status]
    assert.deepEqual(readCodevalancheAgentRunStatusCapabilities(status), {
      started: started === 1,
      occupiesTurn: occupiesTurn === 1,
      mayStillAct: mayStillAct === 1,
      acceptsStop: acceptsStop === 1,
      stopLanded: stopLanded === 1,
      awaitsPersonGate: awaitsPersonGate === 1,
      awaitsRecoveryChoice: awaitsRecoveryChoice === 1,
      endedForConversation: endedForConversation === 1,
      hasResultToAdopt: hasResultToAdopt === 1,
      terminal: terminal === 1,
      listedAsRunningWork: listedAsRunningWork === 1,
      outcome,
    }, status)
  }
})

test("the columns agree with one another on every row", () => {
  for (const status of ALL) {
    const row = readCodevalancheAgentRunStatusCapabilities(status)!
    const at = `${status}: `
    if (!row.started) {
      assert.deepEqual(Object.entries(row).filter(([, value]) => value !== false && value !== null), [], `${at}a run that never began has no capability`)
    }
    if (row.terminal) assert.ok(row.endedForConversation && row.hasResultToAdopt, `${at}a recorded end is an end for the conversation, adopted`)
    if (row.hasResultToAdopt) assert.ok(row.endedForConversation, `${at}only an ended turn is adopted`)
    assert.equal(row.endedForConversation, row.hasResultToAdopt || row.awaitsRecoveryChoice, `${at}ended = adopted, or waiting for the person's choice`)
    assert.equal(row.endedForConversation, row.outcome !== null, `${at}an outcome exactly when the turn ended`)
    assert.ok(!(row.occupiesTurn && row.endedForConversation), `${at}a run cannot both hold the turn and have ended`)
    if (row.mayStillAct) assert.ok(row.occupiesTurn && !row.stopLanded, `${at}a run that can still act holds the turn and was not stopped`)
    assert.equal(row.occupiesTurn && !row.mayStillAct, row.occupiesTurn && row.stopLanded, `${at}holding the turn without acting means a Stop landed`)
    if (row.awaitsPersonGate) assert.ok(row.mayStillAct, `${at}a gate opens onto more work`)
    if (row.acceptsStop) assert.ok(row.started && !row.terminal && !row.stopLanded, `${at}a new Stop needs a begun, unended, unstopped run`)
    if (row.occupiesTurn) assert.ok(row.listedAsRunningWork, `${at}the Running panel shows every run that holds a turn`)
    if (row.awaitsRecoveryChoice) assert.ok(row.listedAsRunningWork && !row.hasResultToAdopt, `${at}an interrupted run stays reachable and is not adopted`)
    if (row.stopLanded && row.endedForConversation) assert.equal(row.outcome, "stopped", `${at}a landed Stop that ended is a stopped turn`)
  }
})

// ---------------------------------------------------------------------------
// 4. The retired lists, status by status. `BEFORE_*` is the list each reader
// held before the table; `CHANGED` names every status whose answer moved.
// ---------------------------------------------------------------------------

/**
 * `waiting_approval` is the KERNEL's spelling of a local approval. The Studio
 * projection never carries it (it shows such a run as `running` with a
 * `pendingApproval`), so readers fed a projection could not meet it; their old
 * lists simply did not name it. The table gives it the same row as the
 * projection's gates. Listed as a change wherever an old list left it out.
 */
const KERNEL_ONLY_GATE = "waiting_approval"

function assertSameExcept(
  name: string,
  read: (status: string | null | undefined) => unknown,
  before: (status: string | null | undefined) => unknown,
  changed: Readonly<Record<string, { before: unknown; after: unknown }>>,
) {
  for (const status of PROBES) {
    const key = String(status)
    const expected = Object.hasOwn(changed, key) ? changed[key]!.after : before(status)
    if (Object.hasOwn(changed, key)) assert.deepEqual(before(status), changed[key]!.before, `${name}(${key}): the recorded "before"`)
    assert.deepEqual(read(status), expected, `${name}(${key})`)
  }
}

const inSet = (members: readonly string[]) => (status: string | null | undefined) => members.includes(status ?? "")

test("the Studio live rule, the goal's cancel rule and the poll are `occupiesTurn`", () => {
  const before = inSet(["running", "running_external_agent", "waiting_user_input", "waiting_remote_approval", "cancel_requested"])
  const changed = { [KERNEL_ONLY_GATE]: { before: false, after: true } }
  assertSameExcept("isCodevalancheDesktopAgentRunLiveStatus", isCodevalancheDesktopAgentRunLiveStatus, before, changed)
  assertSameExcept("canRequestGoalRunCancel", canRequestGoalRunCancel, before, changed)
})

test("a run held at a gate a person opens is `awaitsPersonGate`, by status or by its fields", () => {
  const read = (status: string | null | undefined) => isCodevalancheDesktopAgentProjectionAwaitingPerson({ status } as never)
  assertSameExcept("isCodevalancheDesktopAgentProjectionAwaitingPerson", read, inSet(["waiting_user_input", "waiting_remote_approval"]),
    { [KERNEL_ONLY_GATE]: { before: false, after: true } })
  assert.equal(isCodevalancheDesktopAgentProjectionAwaitingPerson({ status: "running", pendingApproval: { approvalId: "a" } } as never), true)
  assert.equal(isCodevalancheDesktopAgentProjectionAwaitingPerson(null), false)
})

test("the follow's 'the server may still move it' is `not terminal`; a finished run that changed files is no longer live", () => {
  const before = (status: string | null | undefined) => {
    const value = (status ?? "").trim()
    return value.length > 0 && !["finished", "failed", "cancelled"].includes(value)
  }
  // `external_diff_decided` is a finished run that changed files: the server
  // records the decision and finishes the run in the same call
  // (`finishExternalAgentConversationIfSettled`). The follow already ended there.
  assertSameExcept("isAgentChatDesktopRunLiveStatus", isAgentChatDesktopRunLiveStatus, before,
    { external_diff_decided: { before: true, after: false } })
})

test("the follow ends exactly where it ended before: `endedForConversation`, and an empty status", async () => {
  const BEFORE_ENDS = ["finished", "failed", "cancelled", "interrupted", "external_diff_ready", "external_diff_decided", ""]
  for (const status of [...ALL, "", "paused_by_a_future_build"]) {
    let ended: string | null = null
    const outcome = await followAgentChatDesktopRunToTerminal({
      runId: "run-table",
      restore: async () => ({ ok: true, projection: { runId: "run-table", status } as never }),
      isCurrent: () => true,
      onTerminal: (projection) => { ended = projection.status },
      sleep: async () => {},
      maxAttempts: 2,
    })
    assert.equal(outcome, BEFORE_ENDS.includes(status) ? "terminal" : "exhausted", status || "(empty)")
    assert.equal(ended, BEFORE_ENDS.includes(status) ? status : null, status || "(empty)")
  }
})

test("the follow slows down at a person's gate: `awaitsPersonGate`", async () => {
  for (const status of ALL.filter((value) => !hasCodevalancheAgentRunStatusCapability(value, "endedForConversation"))) {
    const intervals: number[] = []
    await followAgentChatDesktopRunToTerminal({
      runId: "run-table",
      restore: async () => ({ ok: true, projection: { runId: "run-table", status } as never }),
      isCurrent: () => true,
      onTerminal: () => {},
      sleep: async (ms) => { intervals.push(ms) },
      intervalMs: 1,
      waitingIntervalMs: 2,
      maxAttempts: 2,
    })
    const gate = ["waiting_remote_approval", "waiting_user_input", KERNEL_ONLY_GATE].includes(status)
    assert.deepEqual(intervals, [1, gate ? 2 : 1], status)
  }
})

test("the reattachment's settled, waiting and adoption sets are `endedForConversation`, `awaitsPersonGate`, `hasResultToAdopt`", () => {
  const settled = inSet(["finished", "failed", "cancelled", "external_diff_ready", "external_diff_decided", "interrupted"])
  assertSameExcept("planAgentChatDesktopRunReattachment.kind",
    (status) => planAgentChatDesktopRunReattachment({ runId: "run-table", status }).kind,
    (status) => (!(status ?? "").trim() || settled((status ?? "").trim()) ? "settled" : "follow"), {})
  assertSameExcept("planAgentChatDesktopRunReattachment.waitingOnUser",
    (status) => {
      const plan = planAgentChatDesktopRunReattachment({ runId: "run-table", status })
      return plan.kind === "follow" && plan.waitingOnUser
    },
    inSet(["waiting_remote_approval", "waiting_user_input"]),
    { [KERNEL_ONLY_GATE]: { before: false, after: true } })
  const entryIds = { userEntryId: "user-1", assistantEntryId: "assistant-1" }
  assertSameExcept("planAgentChatDesktopRunAdoption.reason",
    (status) => planAgentChatDesktopRunAdoption({ status, entryIds: entryIds as never, serverAnswerBody: "Done." }).reason,
    (status) => (inSet(["finished", "failed", "cancelled", "external_diff_ready", "external_diff_decided"])((status ?? "").trim())
      ? "server_owns_turn" : "not_terminal"), {})
})

test("a followed turn that ended well is `outcome: succeeded`: finished, or a native turn that changed files", () => {
  assertSameExcept("legacy followed success", (status) => readCodevalancheAgentRunStatusOutcome(status) === "succeeded",
    inSet(["finished", "external_diff_ready", "external_diff_decided"]), {})
})

test("a watched answer entry ends by the turn's outcome, and is kept while the run holds the turn", () => {
  const before = (status: string | null | undefined) => {
    if (status === "finished" || status === "external_diff_ready" || status === "external_diff_decided") return "finish"
    if (status === "cancelled") return "stop"
    if (status === "failed") return "settle"
    if (["running", "running_external_agent", "waiting_user_input", "waiting_remote_approval", "cancel_requested"].includes(status ?? "")) return "keep"
    return "settle"
  }
  assertSameExcept("planAgentChatWatchedRunAssistantEntryEnd", planAgentChatWatchedRunAssistantEntryEnd, before,
    { [KERNEL_ONLY_GATE]: { before: "settle", after: "keep" } })
})

test("the Running panel lists `listedAsRunningWork` and offers Stop where a Stop is taken, except to an interrupted run", () => {
  assertSameExcept("isCodevalancheRunningWorkStatus", (status) => isCodevalancheRunningWorkStatus(status as never),
    inSet(["running", "running_external_agent", "waiting_remote_approval", "waiting_user_input", "external_diff_ready", "cancel_requested", "interrupted"]),
    { [KERNEL_ONLY_GATE]: { before: false, after: true } })
  const item = (status: string | null | undefined, cancelRequested = false) => ({ status, cancelRequested }) as unknown as CodevalancheRunningWorkItem
  assertSameExcept("canStopCodevalancheRunningWorkItem", (status) => canStopCodevalancheRunningWorkItem(item(status)),
    inSet(["running", "running_external_agent", "waiting_remote_approval", "waiting_user_input", "external_diff_ready"]),
    { [KERNEL_ONLY_GATE]: { before: false, after: true } })
  assert.equal(canStopCodevalancheRunningWorkItem(item("running", true)), false, "a Stop already accepted is not offered again")
})

test("the conversation's live run for the built-in browser is `mayStillAct`: a run on its way out after a Stop asks nothing", () => {
  assertSameExcept("isCodevalancheConversationRunLive",
    (status) => isCodevalancheConversationRunLive({ isRunningAgent: false, projection: { runId: "run_7_table", status } as never }),
    inSet(["running", "running_external_agent", "waiting_remote_approval", "waiting_user_input"]),
    { [KERNEL_ONLY_GATE]: { before: false, after: true } })
  assert.equal(isCodevalancheConversationRunLive({ isRunningAgent: false, projection: { runId: "", status: "running" } as never }), false)
  assert.equal(isCodevalancheConversationRunLive({ isRunningAgent: true, projection: null }), true)
})

test("the companion reads the table: a native turn that changed files is a finished turn, not work and not a question", () => {
  const before = (status: string | null | undefined) => {
    switch (status) {
      case "waiting_remote_approval": case "waiting_user_input": case "external_diff_ready": return "waiting_approval"
      case "running": case "cancel_requested": return "running"
      case "running_external_agent": case "external_diff_decided": return "running_external_agent"
      case "finished": return "finished"
      case "failed": case "interrupted": return "failed"
      case "cancelled": return "cancelled"
      default: return "idle"
    }
  }
  assertSameExcept("mapCompanionRunStatus", (status) => mapCompanionRunStatus({ status }), before, {
    // Before: a native turn that changed files kept the pet "working" for ever
    // (it never projects `finished`, Lot fidelity F-C) ...
    external_diff_decided: { before: "running_external_agent", after: "finished" },
    // ... and, for the moment before, "waiting" -- the mood that asks the
    // person for something, while nobody was asked anything.
    external_diff_ready: { before: "waiting_approval", after: "finished" },
    [KERNEL_ONLY_GATE]: { before: "idle", after: "waiting_approval" },
  })
  assert.equal(mapCompanionRunStatus({ status: "running", hasPendingApproval: true }), "waiting_approval")
})

test("a Stop is confirmed by a run that ended for the conversation, including a native turn that changed files", async () => {
  const BEFORE_CONFIRMED = ["cancelled", "interrupted", "failed", "finished"]
  for (const status of [...ALL, "paused_by_a_future_build"]) {
    const outcome = await cancelCodevalancheDesktopAgentRun({
      projection: { runId: "run-table", status: "running" } as never,
      conversationKey: "workspace:conversation",
      isAuthorityCurrent: () => true,
      readRunningElapsedMs: () => 0,
      cancelRun: async () => ({ ok: true, error: null, projection: { runId: "run-table", status } as never }),
      setDesktopAgentProjection: () => {},
      refreshRunHistory: () => {},
      setError: () => {},
      dispatchChatActionForConversation: () => {},
    })
    const confirmed = BEFORE_CONFIRMED.includes(status) || status === "external_diff_ready" || status === "external_diff_decided"
    assert.deepEqual(outcome, { status: confirmed ? "confirmed" : "pending" }, status)
  }
})

const WORKSPACE_ID = "workspace-table"
const CONVERSATION_ID = "conversation-table"
const RUN_ID = "run_9_table"

function historyItem(status: string) {
  return {
    runId: RUN_ID, status, summary: "", durationMs: null, workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID,
    workspaceRoot: null, workspaceRootRef: null, engineLabel: null, proofCardStatus: "incomplete", proofVerified: false,
    proofClaimCounts: { verified: 0, unverified: 0, unknown: 0, failed: 0, waived: 0 }, changedPathCount: 0,
    diffDecisionResult: null, eventCount: 3, lastSeq: 3, lastTs: "2026-10-09T10:00:00.000Z",
  } as never
}

const PROMPT_ONLY = [{ id: `message:desktop-run-user:${RUN_ID}`, kind: "user", relatedId: RUN_ID }]

test("a queued native run that changed files and ended unobserved has its answer read once, like a finished one", () => {
  const select = (historyStatus: string, projection: unknown = null) => selectAgentChatUnobservedTerminalRunToHydrate({
    workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID, projection: projection as never,
    runHistory: [historyItem(historyStatus)], entries: PROMPT_ONLY, lifecycleOwnsRun: false, isAlreadyAttempted: () => false,
  })
  // Before: only `finished`, `failed` and `cancelled` were read. A native turn
  // that changed files ends `external_diff_decided` and never `finished`, so
  // its answer stayed missing under the prompt.
  for (const status of ["finished", "failed", "cancelled", "external_diff_decided"]) assert.equal(select(status), RUN_ID, status)
  // Not yet finished on the server, interrupted (its own recovery path), or live: no read.
  for (const status of ALL.filter((value) => !["finished", "failed", "cancelled", "external_diff_decided"].includes(value))) {
    assert.equal(select(status), null, status)
  }
  // A stale "working" history with this run's own ended first read.
  for (const status of ["finished", "external_diff_decided"]) {
    assert.equal(select("running_external_agent", { runId: RUN_ID, status }), RUN_ID, `running_external_agent + ${status}`)
    assert.equal(select("running", { runId: RUN_ID, status }), RUN_ID, `running + ${status}`)
  }
  // A history held at a gate is not a stale "working" one: unchanged.
  assert.equal(select("waiting_user_input", { runId: RUN_ID, status: "finished" }), null)
  assertSameExcept("isAgentChatRunHydrationTerminalStatus", isAgentChatRunHydrationTerminalStatus,
    inSet(["finished", "failed", "cancelled"]), { external_diff_decided: { before: false, after: true } })
})

test("a stopped turn whose run finished with changes before the Stop landed is read at once", () => {
  const read = (status: string) => selectAgentChatStoppedRunToRead({
    conversationKey: `${WORKSPACE_ID}:${CONVERSATION_ID}`,
    projection: { runId: RUN_ID, status } as never,
    serverEntries: [],
    localEntries: [{ id: buildAgentChatStoppedTurnAssistantEntryId(RUN_ID), role: "assistant", runId: RUN_ID, createdAt: "2026-10-09T10:00:00.000Z" }],
  })
  for (const status of ["failed", "finished"]) assert.deepEqual(read(status), { runId: RUN_ID, ended: true }, status)
  // Before: `ended: false`, so the first read waited the 2 s a Stop takes to be written.
  assert.deepEqual(read("external_diff_decided"), { runId: RUN_ID, ended: true })
  for (const status of ["running", "cancel_requested", "interrupted", "external_diff_ready"]) {
    assert.deepEqual(read(status), { runId: RUN_ID, ended: false }, status)
  }
})

test("the recovery report calls a run clean when it never began or its end is recorded, for every kernel status", () => {
  const kernel = readUnionMembers(GENERATED_RUN_STATUS_SOURCE, "CodevalancheAgentRunStatus")
  for (const status of kernel) {
    for (const liveness of ["worker_live", "worker_dead", "unknown"] as const) {
      const report = buildCodevalancheInterruptedRunReport({
        runState: { status, toolCalls: [] } as never,
        liveness,
        changedFiles: { state: "unavailable", reason: "test" },
      })
      // The list this replaced: idle, finished, failed, cancelled.
      const atRest = ["idle", "finished", "failed", "cancelled"].includes(status)
      const expected = atRest ? "clean"
        : liveness === "worker_live" ? "still_running"
          // ui-1141 (9 Nov 2026): a run with no live worker and no mark that a restart cut it is a stopped run and
          // offers nothing; it used to read "unknown" and open a large panel over a run that had simply ended.
          : status === "interrupted" || liveness === "worker_dead" ? "interrupted" : "clean"
      assert.equal(report.disposition, expected, `${status} / ${liveness}`)
    }
  }
})
