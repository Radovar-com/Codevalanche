import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioResultsPlace } from "../../app/studio/_components/codevalancheStudioResultsPlace.ts"

// F01 (23 Dec 2026): the Results destination of the project panel read nothing, because only the results pane counted.
const place = (more: object = {}) => codevalancheStudioResultsPlace({ openKinds: ["worker"], maximized: null, threadOpen: false, destination: "results", ...more })

test("results are read while the panel or their own pane shows them, and only then", () => {
  assert.deepEqual(place(), { open: true, visible: true, inPanel: true })
  assert.deepEqual(place({ maximized: "worker" }), { open: true, visible: true, inPanel: true })
  assert.deepEqual(place({ destination: "threads" }), { open: false, visible: false, inPanel: false })
  assert.deepEqual(place({ threadOpen: true }), { open: false, visible: false, inPanel: false }, "a thread is in the panel's place")
  assert.deepEqual(place({ openKinds: ["artifacts"], destination: "threads" }), { open: true, visible: true, inPanel: false })
  assert.deepEqual(place({ openKinds: ["artifacts"], maximized: "browser" }), { open: true, visible: false, inPanel: false })
  assert.deepEqual(place({ maximized: "browser" }), { open: true, visible: false, inPanel: false }, "covered: opening a result opens a pane that shows")
  assert.deepEqual(place({ openKinds: [] }), { open: false, visible: false, inPanel: false })
})
