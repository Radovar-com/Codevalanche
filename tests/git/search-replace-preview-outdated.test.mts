import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

import { preview, applied } from "../_helpers/searchReplacementPlan.mts"

const report = {
  workspaceId: "w", query: "foo", caseSensitive: false, wholeWord: false, includePatterns: [], excludePatterns: [],
  files: ["a.txt", "b.txt"].map(path => ({
    path, contentSha256: "a".repeat(64), sizeBytes: 3, matchCount: 1, truncated: false,
    matches: [{
      matchId: path + ":0", matchText: "foo", startOffset: 0, endOffset: 3, byteStart: 0, byteEnd: 3,
      lineNumber: 1, columnNumber: 1, linePreview: "foo", previewMatchStart: 0, previewMatchEnd: 3,
    }],
  })),
  matchCount: 2, fileCount: 2, scannedFileCount: 2, skippedFiles: [], truncated: false, truncationReason: null,
  generatedAt: "2000-01-01T00:00:00Z",
}

/** The panel's controller over an engine whose previews and replacements are answered by the test. */
function panel() {
  const host = createHookHost()
  const waiting: { action: string; selections: { path: string }[]; answer(body: object, ok?: boolean): Promise<void> }[] = []
  const request = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET") return Response.json({ ok: true, report })
    const reply = deferred<Response>()
    waiting.push({ ...JSON.parse(init.body!), answer: async (body, ok = true) => {
      reply.resolve(Response.json({ ok, ...body }, { status: ok ? 200 : 500 }))
      await new Promise(resolve => setImmediate(resolve))
    } })
    return reply.promise
  }
  const { useCodevalancheStudioSearchReplaceController } = loadWholeModule("app/studio/_components/containers/useCodevalancheStudioSearchReplaceController.ts", {
    react: host.react,
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { codevalancheRouteFetchWithin: () => request },
  })
  let dirtyPaths: string[] = []
  const draw = () => host.render(() => useCodevalancheStudioSearchReplaceController({
    workspaceId: "w", dirtyPaths: [...dirtyPaths], onSelectPath: async () => {}, onWorkspaceFilesChanged: async () => {},
  }))
  /** Draws until the effects settle, as React does. */
  const now = () => { draw(); return draw() }
  return {
    waiting, now,
    edit(...paths: string[]) { dirtyPaths = paths; return now() },
    async found() {
      now().dispatch({ type: "setQuery", value: "foo" })
      await now().onSubmitSearch({ preventDefault() {} })
      assert.equal(now().state.status, "results")
    },
  }
}

test("a preview retired by an edit in one of its files gives the panel back, and its late answer changes nothing", async () => {
  for (const late of ["answer", "failure"]) {
    const { waiting, now, edit, found } = panel()
    await found()
    void now().onPreviewReplacement()
    assert.equal(now().state.status, "planning")
    assert.equal(edit("b.txt").state.status, "results", "the panel does not wait for a preview nobody will show")

    void now().onPreviewReplacement()
    assert.deepEqual(waiting[1].selections.map(selection => selection.path), ["a.txt"])
    assert.equal(now().state.status, "planning")
    await waiting[0].answer(late === "answer" ? { plan: preview(undefined, "d") } : { error: "old" }, late === "answer")
    assert.deepEqual([now().state.status, now().state.plan, now().state.error], ["planning", null, null], "the newer preview still waits for its own answer")
    await waiting[1].answer({ plan: preview(["a.txt"], "e") })
    assert.deepEqual([now().state.status, now().state.plan.planSha256], ["preview", "e".repeat(64)])

    assert.deepEqual([edit().state.status, now().state.plan], ["results", null], "a shown preview goes with the files it named")
  }
})

test("an edit in a file without results keeps the preview", async () => {
  const { waiting, now, edit, found } = panel()
  await found()
  void now().onPreviewReplacement()
  assert.equal(edit("notes.md").state.status, "planning")
  await waiting[0].answer({ plan: preview() })
  assert.equal(now().state.status, "preview")
})

test("an edit while the replacement is applied leaves its answer to the engine", async () => {
  const { waiting, now, edit, found } = panel()
  await found()
  void now().onPreviewReplacement()
  now()
  await waiting[0].answer({ plan: preview() })
  void now().onApplyReplacement()
  assert.equal(edit("b.txt").state.status, "applying")
  await waiting[1].answer({ result: applied })
  assert.equal(now().state.status, "applied")
})

test("a replacement preview belongs to exactly the selected files and text", async () => {
  for (const change of [
    { workspaceId: "other" }, { query: "bar" }, { replacement: "else" },
    { fileCount: 1 }, { matchCount: 4 }, { selectedCount: 1 }, { totalByteDelta: 0 },
    { planSha256: "short" }, { files: null }, preview(["a.txt", "a.txt"]), preview(["a.txt", "x.txt"]),
  ]) {
    const { waiting, now, found } = panel()
    await found()
    void now().onPreviewReplacement()
    await waiting[0].answer({ plan: { ...preview(), ...change } })
    assert.equal(now().state.plan, null)
    assert.ok(now().state.error)
  }
})
