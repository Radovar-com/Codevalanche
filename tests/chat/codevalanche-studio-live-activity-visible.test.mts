import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import {
  buildCodevalancheResponseTimelineParts,
} from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

/**
 * P13. While a Claude Full Access turn ran, the Studio showed nothing at all: no tool row, no
 * status, and no partial answer. Measured with a MutationObserver installed before the send, the
 * set of testids on screen mid-run was identical to the set at rest.
 *
 * The cause is a hand-off that both sides drop. The response timeline renders nothing when it has
 * no parts, and its live part is suppressed whenever a local assistant entry is streaming - on the
 * assumption that the entry is already showing progress. For this route that entry stays empty
 * until the answer lands, so suppressing the live row leaves the user with silence.
 *
 * The live row is therefore suppressed only by an entry that actually has something to show.
 */

const RUNNING_PROJECTION = {
  runId: "run_1",
  status: "running_external_agent",
  childActivities: [],
} as never

function parts(showLiveStatus: boolean) {
  return buildCodevalancheResponseTimelineParts({
    projection: RUNNING_PROJECTION,
    runHistory: [],
    isRunningAgent: true,
    runningMode: "write",
    runningStatusLabel: "Working",
    runningElapsedMs: 4000,
    showLiveStatus,
    runningReviewCompare: null,
    budgetApprovalPause: null,
    workspaceRevisionNotice: null,
  } as never)
}

test("a running turn with the live row allowed produces something to render", () => {
  const built = parts(true)
  assert.equal(built.length > 0, true)
  assert.equal(built[0].kind, "live")
})

test("suppressing the live row leaves the timeline empty, which renders nothing", () => {
  assert.deepEqual([...parts(false)], [], "this is the state the user was left in")
})

test("no streaming entry suppresses the live row: it is the run's one status line", () => {
  // Items 3/14 (owner, 7 Oct 2026). This pin used to require that a streaming
  // entry WITH content suppress the live row, because that entry drew its own
  // "Receiving response · <elapsed>" marker. With steered messages that marker
  // sat inside the answer ABOVE the person's later messages, so the run read
  // as finished. The entry no longer draws a marker; the live row stays under
  // the transcript for the whole run, and only a verdict already in the
  // transcript retires it. The P13 silence above stays impossible: nothing
  // that can be empty suppresses it any more.
  const panel = readCodevalancheStudioChatPanelSource()
  assert.doesNotMatch(panel, /hasStreamingLocalAssistantEntryWithContent/)
  assert.match(
    panel,
    /showLiveStatus=\{!terminalVerdictAlreadyInTranscript\}/,
    "the live row must survive every streaming entry, or the status leaves the bottom of the transcript",
  )
})
