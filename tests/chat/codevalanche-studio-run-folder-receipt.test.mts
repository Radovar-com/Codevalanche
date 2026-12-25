import assert from "node:assert/strict"
import "../_helpers/repair-r13/L14/_loader/register.mts"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { buildCodevalancheResponseTimelineParts, describeCodevalancheRunFileSafety } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { readCodevalancheAgentRunFolder } from "../../lib/agent/codevalancheChatStudioPresentation.ts"

const { FolderRow } = await import("../../app/studio/_components/CodevalancheResponseTimelineRunRows.tsx")

/**
 * Tipar 8: before the agent's first command the turn names the
 * folder the agent was launched in, so two look-alike copies of a project
 * cannot be confused. The line is quiet, first, and only on a working turn.
 */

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

test("a working turn names its launch folder first and keeps its live line", () => {
  const built = parts({ status: "running_external_agent", runFolder: COPY })
  assert.deepEqual(built.map(part => part.kind), ["folder", "live"])
  assert.equal((built[0] as { path: string }).path, COPY)
})

test("no folder line when the run names none, or once the run has ended", () => {
  assert.deepEqual(parts({ status: "running_external_agent" }).map(part => part.kind), ["live"])
  assert.equal(parts({ status: "finished", runFolder: COPY }, false).some(part => part.kind === "folder"), false)
})

test("the folder is the one the launch request named, not the project's registered root", () => {
  const state = { workspace: { id: "ws", rootRef: "local:C:\\project" } } as never
  assert.equal(readCodevalancheAgentRunFolder(state, { workspaceRoot: ` ${COPY} ` }), COPY)
  assert.equal(readCodevalancheAgentRunFolder(state, {}), "C:\\project")
  assert.equal(readCodevalancheAgentRunFolder({ workspace: null } as never, undefined), null)
})

test("the line shows the whole path in the reader's words", () => {
  const html = renderToStaticMarkup(createElement(FolderRow, { part: { kind: "folder", id: "folder:run_1", path: COPY } }))
  assert.match(html, /data-testid="codevalanche-run-folder-line"/u)
  assert.ok(html.includes(`Working in ${COPY}`), html)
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
