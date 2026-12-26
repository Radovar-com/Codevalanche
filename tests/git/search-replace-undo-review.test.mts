import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

type Sent = { action: string; acknowledgeExternalChanges?: boolean; reviewedStateSha256?: string }

const applied = { runId: "r", undoSnapshotId: "u", changedPaths: ["a.txt", "b.txt"], plan: { fileCount: 2, matchCount: 2 } }

/** The panel's controller over an engine that gives these answers to its changes, in order. */
async function panel(...answers: { status: number; body: object }[]) {
  const host = createHookHost()
  const sent: Sent[] = []
  const match = { matchId: "m", matchText: "foo", startOffset: 0, endOffset: 3, byteStart: 0, byteEnd: 3 }
  const report = { files: [{ path: "a.txt", contentSha256: "a", matches: [match] }], matchCount: 1, fileCount: 1, skippedFiles: [], truncated: false }
  const request = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET") return Response.json({ ok: true, report })
    const body = JSON.parse(init.body!) as Sent
    if (body.action === "plan") return Response.json({ ok: true, plan: { planSha256: "p" } })
    sent.push(body)
    const { status, body: answer } = answers.shift()!
    return Response.json({ ok: status === 200, ...answer }, { status })
  }
  const { useCodevalancheStudioSearchReplaceController } = loadWholeModule("app/studio/_components/containers/useCodevalancheStudioSearchReplaceController.ts", {
    react: host.react,
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { codevalancheRouteFetchWithin: () => request },
  })
  let reads = 0
  const draw = () => host.render(() => useCodevalancheStudioSearchReplaceController({
    workspaceId: "w", dirtyPaths: [], onSelectPath: async () => {}, onWorkspaceFilesChanged: async () => { reads++ },
  }))
  const now = () => { draw(); return draw() }
  now().dispatch({ type: "setQuery", value: "foo" })
  await now().onSubmitSearch({ preventDefault() {} })
  await now().onPreviewReplacement()
  await now().onApplyReplacement()
  return { sent, now, reads: () => reads }
}

test("Restore anyway confirms the files of the warning, and a newer warning is shown and confirmed on its own", async () => {
  const stale = (paths: string[], reviewedStateSha256: string) =>
    ({ status: 409, body: { code: "undo_stale", error: "stale", divergedPaths: paths, reviewedStateSha256 } })
  const { sent, now } = await panel(
    { status: 200, body: { result: applied } },
    stale(["a.txt"], "first"),
    stale(["a.txt", "b.txt"], "second"),
    { status: 200, body: { result: { restoredPaths: ["a.txt", "b.txt"] } } },
  )
  await now().onUndoReplacement()
  assert.deepEqual([now().state.undoDivergedPaths, now().state.error], [["a.txt"], null])

  await now().onUndoReplacement({ acknowledgeExternalChanges: true })
  assert.deepEqual(now().state.undoDivergedPaths, ["a.txt", "b.txt"])
  assert.match(now().state.error, /changed since your review/)

  await now().onUndoReplacement({ acknowledgeExternalChanges: true })
  assert.deepEqual([now().state.applied, now().state.undoDivergedPaths, now().state.error], [null, [], null])
  assert.deepEqual(sent.slice(1).map(body => [body.acknowledgeExternalChanges, body.reviewedStateSha256]),
    [[false, undefined], [true, "first"], [true, "second"]])
})

test("a replacement that was written before something failed keeps its undo beside the error", async () => {
  const { sent, now, reads } = await panel(
    { status: 500, body: { code: "verification_failed", error: "failed", result: applied } },
    { status: 200, body: { result: { restoredPaths: ["a.txt", "b.txt"] } } },
  )
  assert.deepEqual([now().state.applied?.changedPaths, now().state.applied?.undoSnapshotId], [["a.txt", "b.txt"], "u"])
  assert.ok(now().state.error)
  assert.equal(reads(), 1, "the open files are read again")
  await now().onUndoReplacement()
  assert.deepEqual([sent.at(-1)!.action, now().state.applied], ["undo", null])
})

test("a replacement refused before anything was written offers no undo", async () => {
  const { now, reads } = await panel({ status: 409, body: { code: "plan_changed", error: "changed" } })
  assert.deepEqual([now().state.applied, reads()], [null, 0])
  assert.ok(now().state.error)
})

test("searching again in this workspace keeps the last receipt until undo restores the files", async () => {
  for (const status of [200, 500]) {
    const { now } = await panel(
      { status, body: { result: applied, ...(status === 500 ? { code: "verification_failed", error: "failed" } : {}) } },
      { status: 200, body: { result: { ok: true, undoSnapshotId: "u", restoredPaths: applied.changedPaths } } },
    )
    await now().onSubmitSearch({ preventDefault() {} })
    assert.equal(now().state.status, "results")
    assert.equal(now().state.applied?.undoSnapshotId, "u")
    await now().onPreviewReplacement()
    assert.ok(now().state.plan)
    await now().onUndoReplacement()
    assert.deepEqual([now().state.applied, now().state.plan, now().state.report], [null, null, null])
  }
})
