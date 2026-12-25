import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const match = (id: string) => ({ matchId: id, matchText: "foo", startOffset: 0, endOffset: 3, byteStart: 0, byteEnd: 3 })
const report = { files: ["a.txt", "b.txt"].map(path => ({ path, contentSha256: path, matches: [match(path)] })), matchCount: 2, fileCount: 2, skippedFiles: [], truncated: false }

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
    await waiting[0].answer(late === "answer" ? { plan: { planSha256: "old" } } : { error: "old" }, late === "answer")
    assert.deepEqual([now().state.status, now().state.plan, now().state.error], ["planning", null, null], "the newer preview still waits for its own answer")
    await waiting[1].answer({ plan: { planSha256: "new" } })
    assert.deepEqual([now().state.status, now().state.plan.planSha256], ["preview", "new"])

    assert.deepEqual([edit().state.status, now().state.plan], ["results", null], "a shown preview goes with the files it named")
  }
})

test("an edit in a file without results keeps the preview", async () => {
  const { waiting, now, edit, found } = panel()
  await found()
  void now().onPreviewReplacement()
  assert.equal(edit("notes.md").state.status, "planning")
  await waiting[0].answer({ plan: { planSha256: "p" } })
  assert.equal(now().state.status, "preview")
})

test("an edit while the replacement is applied leaves its answer to the engine", async () => {
  const { waiting, now, edit, found } = panel()
  await found()
  void now().onPreviewReplacement()
  now()
  await waiting[0].answer({ plan: { planSha256: "p" } })
  void now().onApplyReplacement()
  assert.equal(edit("b.txt").state.status, "applying")
  await waiting[1].answer({ result: { runId: "r", undoSnapshotId: "u", changedPaths: ["a.txt"], plan: { fileCount: 1, matchCount: 1 } } })
  assert.equal(now().state.status, "applied")
})
