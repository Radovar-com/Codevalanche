import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

import { applied, preview } from "../_helpers/searchReplacementPlan.mts"

type Sent = { action: string; acknowledgeExternalChanges?: boolean; reviewedStateSha256?: string }

/** The panel's controller over an engine that gives these answers to its changes, in order. */
type Answer = { status: number; body: object }
function panel(...answers: Answer[]) {
  return panelFor(preview(), ...answers)
}
async function panelFor(plan: ReturnType<typeof preview>, ...answers: Answer[]) {
  const host = createHookHost()
  const sent: Sent[] = []
  const report = {
    workspaceId: "w", query: "foo", caseSensitive: false, wholeWord: false, includePatterns: [], excludePatterns: [],
    files: plan.files.map(({ path, preimageSha256, hunks }) => ({
      path, contentSha256: preimageSha256, sizeBytes: 3, matchCount: 1, truncated: false,
      matches: [{
        matchId: path + ":0", matchText: hunks[0].before, startOffset: 0, endOffset: 3, byteStart: 0, byteEnd: 3,
        lineNumber: 1, columnNumber: 1, linePreview: hunks[0].before, previewMatchStart: 0, previewMatchEnd: 3,
      }],
    })),
    matchCount: 2, fileCount: 2, scannedFileCount: 2, skippedFiles: [], truncated: false, truncationReason: null,
    generatedAt: "2000-01-01T00:00:00Z",
  }
  const request = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET") return Response.json({ ok: true, report })
    const body = JSON.parse(init.body!) as Sent
    if (body.action === "plan") return Response.json({ ok: true, plan })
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
  now().dispatch({ type: "setReplacement", value: plan.replacement })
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
    stale(["a.txt"], "1".repeat(64)),
    stale(["a.txt", "b.txt"], "2".repeat(64)),
    { status: 200, body: { result: { ok: true, undoSnapshotId: "u", restoredPaths: ["a.txt", "b.txt"] } } },
  )
  await now().onUndoReplacement()
  assert.deepEqual([now().state.undoDivergedPaths, now().state.error], [["a.txt"], null])

  await now().onUndoReplacement({ acknowledgeExternalChanges: true })
  assert.deepEqual(now().state.undoDivergedPaths, ["a.txt", "b.txt"])
  assert.match(now().state.error, /changed since your review/)

  await now().onUndoReplacement({ acknowledgeExternalChanges: true })
  assert.deepEqual([now().state.applied, now().state.undoDivergedPaths, now().state.error], [null, [], null])
  assert.deepEqual(sent.slice(1).map(body => [body.acknowledgeExternalChanges, body.reviewedStateSha256]),
    [[false, undefined], [true, "1".repeat(64)], [true, "2".repeat(64)]])
})

test("a replacement that was written before something failed keeps its undo beside the error", async () => {
  const { sent, now, reads } = await panel(
    { status: 500, body: { code: "verification_failed", error: "failed", result: applied } },
    { status: 200, body: { result: { ok: true, undoSnapshotId: "u", restoredPaths: ["a.txt", "b.txt"] } } },
  )
  assert.deepEqual([now().state.applied?.changedPaths, now().state.applied?.undoSnapshotId], [["a.txt", "b.txt"], "u"])
  assert.ok(now().state.error)
  assert.equal(now().state.notice, null, "an undo receipt after failure does not certify every planned write")
  assert.equal(now().state.applied?.unverified, true)
  assert.equal(reads(), 1, "the open files are read again")
  await now().onUndoReplacement()
  assert.deepEqual([sent.at(-1)!.action, now().state.applied], ["undo", null])
})

test("a replacement refused before anything was written offers no undo", async () => {
  const { now, reads } = await panel({ status: 409, body: { code: "plan_changed", error: "changed" } })
  assert.deepEqual([now().state.applied, reads()], [null, 0])
  assert.ok(now().state.error)
})

test("a different preview or set of changed files cannot provide an undo receipt, even on failure", async () => {
  for (const status of [200, 500]) for (const change of [
    { plan: preview(undefined, "f") }, { changedPaths: ["a.txt"] }, { changedPaths: ["a.txt", "a.txt"] },
    { changedPaths: ["a.txt", "c.txt"] }, { ok: false }, { undoSnapshotId: "" },
  ]) {
    const { now } = await panel({ status, body: { result: { ...applied, ...change } } })
    assert.equal(now().state.applied, null)
    assert.ok(now().state.error)
  }
})

test("undo keeps its receipt on a success for another snapshot or file", async () => {
  for (const result of [{ undoSnapshotId: "other", restoredPaths: ["a.txt"] }, { undoSnapshotId: "u", restoredPaths: ["x"] }]) {
    const { now } = await panel({ status: 200, body: { result: applied } }, { status: 200, body: { result: { ok: true, ...result } } })
    await now().onUndoReplacement()
    assert.equal(now().state.applied?.undoSnapshotId, "u")
    assert.ok(now().state.error)
  }
})

test("undo never offers to confirm files outside the replacement", async () => {
  const { now } = await panel({ status: 200, body: { result: applied } },
    { status: 409, body: { code: "undo_stale", divergedPaths: ["c.txt"], reviewedStateSha256: "1".repeat(64) } })
  await now().onUndoReplacement()
  assert.equal(now().state.undoReviewedState, null)
  assert.deepEqual(now().state.undoDivergedPaths, [])
  assert.ok(now().state.error)
})

test("a legacy conflict without a review token keeps undo without enabling an unbound confirmation", async () => {
  const { now } = await panel({ status: 200, body: { result: applied } },
    { status: 409, body: { code: "undo_stale", error: "changed", divergedPaths: ["a.txt"] } })
  await now().onUndoReplacement()
  assert.equal(now().state.applied?.undoSnapshotId, "u")
  assert.equal(now().state.undoReviewedState, null)
  assert.deepEqual(now().state.undoDivergedPaths, [])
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

test("a failed confirmation cannot leave a previous warning available to retry", async () => {
  for (const review of [{ divergedPaths: ["b.txt"] }, { divergedPaths: ["other.txt"], reviewedStateSha256: "2".repeat(64) }]) {
    const { now, sent } = await panel(
      { status: 200, body: { result: applied } },
      { status: 409, body: { code: "undo_stale", divergedPaths: ["a.txt"], reviewedStateSha256: "1".repeat(64) } },
      { status: 409, body: { code: "undo_stale", ...review } },
      { status: 409, body: { code: "undo_receipt_unavailable" } },
    )
    await now().onUndoReplacement()
    await now().onUndoReplacement({ acknowledgeExternalChanges: true })
    assert.equal(sent.at(-1)?.reviewedStateSha256, "1".repeat(64))
    assert.ok(now().state.error)
    assert.deepEqual([now().state.undoDivergedPaths, now().state.undoReviewedState], [[], null])
    await now().onUndoReplacement({ acknowledgeExternalChanges: true })
    assert.equal(sent.at(-1)?.acknowledgeExternalChanges, false)
    assert.equal(sent.at(-1)?.reviewedStateSha256, undefined)
  }
})

test("an undo error inside or outside the result overrides a positive flag", async () => {
  const result = { ok: true, undoSnapshotId: "u", restoredPaths: applied.changedPaths }
  for (const body of [{ result, code: "undo_stale" }, { result: { ...result, error: "failed" } }, { result: { ...result, code: "failed" } }]) {
    const { now } = await panel({ status: 200, body: { result: applied } }, { status: 200, body })
    await now().onUndoReplacement()
    assert.equal(now().state.applied?.undoSnapshotId, "u")
    assert.ok(now().state.error)
  }
})

test("replacement counts ignore matches already equal to the replacement without narrowing the undo receipt", async () => {
  const plan = preview()
  plan.replacement = "foo"
  plan.totalByteDelta = 0
  for (const file of plan.files) {
    file.nextSizeBytes = 3
    file.byteDelta = 0
    file.hunks[0].after = "foo"
  }
  plan.files[0].hunks[0].before = "FOO"
  plan.files[1].preimageSha256 = plan.files[1].postimageSha256
  for (const changedPaths of [["a.txt"], ["a.txt", "b.txt"]]) {
    const { now } = await panelFor(plan, { status: 200, body: { result: { ...applied, plan, changedPaths } } })
    assert.ok(now().state.notice)
    const receipt = now().state.applied
    assert.deepEqual([receipt.fileCount, receipt.matchCount, receipt.changedPaths], [1, 1, changedPaths])
  }
})

test("generated replacement plan preserves the exact native plan and apply digest in their original key order", async () => {
  const { readFileSync } = await import("node:fs")
  const { createHash } = await import("node:crypto")
  const { readWorkspaceReplacement: read } = loadWholeModule("lib/codevalanche/workspace/workspaceSearchReplaceContract.ts")
  const { nativeSteps } = JSON.parse(readFileSync(new URL("../fixtures/fn1-projects/disk-native.json", import.meta.url), "utf8"))
  const pick = (name: string) => nativeSteps.find((row: { name: string }) => row.name === name).response.value
  const plan = pick("replace-plan"), result = pick("replace-apply")
  const { workspaceId, query, replacement, planSha256 } = plan
  const body = { query, replacement, dirtyPaths: [], selections: plan.files.map(({ path, preimageSha256 }: {
    path: string; preimageSha256: string
  }) => ({ path, preimageSha256 })) }
  const preview = read({ ok: true, workspaceId, plan }, true, workspaceId, { ...body, action: "plan" })
  const applied = read({ ok: true, workspaceId, result }, true, workspaceId, { ...body, action: "apply", expectedPlanSha256: planSha256 })
  assert.equal(preview?.action, "plan")
  assert.equal(applied?.action, "apply")
  for (const [actual, native] of [[preview.plan, plan], [applied.result.plan, result.plan]]) {
    assert.equal(JSON.stringify(actual), JSON.stringify(native))
    const bare = Object.fromEntries(Object.entries(actual).slice(0, 5))
    assert.equal(createHash("sha256").update(JSON.stringify(bare)).digest("hex"), native.planSha256)
  }
  for (const wrong of [{ ...plan, selectedCount: "1" }, { ...plan, fileCount: undefined, renamedCount: plan.fileCount }]) {
    assert.equal(read({ ok: true, workspaceId, plan: wrong }, true, workspaceId, { ...body, action: "plan" }), null)
  }
})

test("generated replacement fields, refusal codes and scalar limits follow the native POST owner", async () => {
  const { readFileSync } = await import("node:fs")
  const { renderReplacementPlan, replacementOutput } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const { ReplacementPath, ReplacementMatchText } = await import("../../lib/generated/contracts/workspace-routes/replacement-plan.ts")
  const source = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const current = source(replacementOutput)
  assert.equal(renderReplacementPlan(source), current)
  const change = (from: string, to: string) => renderReplacementPlan((file: string) => source(file).replace(from, to))
  assert.notEqual(change('plan["selectedCount"]', 'plan["selectionTotal"]'), current)
  assert.notEqual(change('"lineNumber":p.line', '"row":p.line'), current)
  assert.notEqual(change('"stale_preimage"', '"stale_revision"'), current)
  assert.notEqual(change('"overlapping_selection"', '"selection_overlap"'), current)
  assert.throws(() => change('json!(selections.len())', 'json!(selections.len().to_string())'), /replacement projection/)
  assert.throws(() => change('"matchCount":edits.len()', '"matchCount":false'), /replacement projection/)
  assert.notEqual(change('base("matchText"), 1, 400', 'base("matchText"), 1, 399'), current)
  assert.throws(() => change("let n = s.chars().count();", "let n = s.len();"), /Project read contract/)
  for (const [schema, limit] of [[ReplacementPath, 240], [ReplacementMatchText, 400]] as const) {
    assert.equal(schema.safeParse("😀".repeat(limit)).success, true)
    assert.equal(schema.safeParse("😀".repeat(limit) + "x").success, false)
  }
})
