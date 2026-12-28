import assert from "node:assert/strict"
import "../_helpers/repair-r13/L14/_loader/register.mts"
import test from "node:test"

import { buildCodevalancheResponseTimelineParts, describeCodevalancheRunFileSafety } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"

const COPY = "C:\\Users\\dev\\Desktop\\SampleApp\\_worktrees\\copy-b"

function parts(projection: Record<string, unknown>, isRunningAgent = true) {
  return buildCodevalancheResponseTimelineParts({
    projection: { runId: "run_1", childActivities: [], ...projection } as never,
    runHistory: [],
    isRunningAgent,
    runningMode: "write",
    runningStatusLabel: "Working",
    runningElapsedMs: 1000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  } as never)
}

// Maintainer, 27 Dec 2026: "Working in <folder>" came with every message; a working turn says only that it works.
test("a working turn draws its live line and never the folder it works in", () => {
  assert.deepEqual(parts({ status: "running_external_agent", runFolder: COPY }).map(part => part.kind), ["live"])
})

test("a file left empty that git still holds is shown with the command, and blames nobody", () => {
  const shown = describeCodevalancheRunFileSafety([
    { kind: "emptied_unrestored", path: "art.psd", reason: "left_to_git" },
    { kind: "emptied_unrestored", path: "draft.md", reason: "unsaved_changes_before_run" },
  ])
  assert.deepEqual(shown.summary, ["Left empty by this run: 2 files"])
  assert.deepEqual(shown.lines[0], {
    id: "emptied_unrestored:art.psd",
    path: "art.psd",
    text: "Left empty by this run: 1 file",
    restoreCommand: "git restore -- art.psd",
  })
  assert.match(shown.lines[1]!.text, /unsaved changes before the run/u)
  assert.equal(shown.lines[1]!.restoreCommand, null)
})
