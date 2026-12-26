/**
 * Continue on the window's recovery notice belongs to the run it shows. Two
 * conversations of one project each hold a cut run; opening the second one
 * autosaves its run over the first in the durable record while the notice still
 * shows the first. The server's refusal is proven in Rust
 * (codevalanche-projects/tests/recovery_api.rs); this is the window's side.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const settle = () => new Promise((resolve) => setImmediate(resolve))

function mount(t: test.TestContext) {
  const host = createHookHost()
  const record = { runId: "run_a", conversationId: "chat_a" }
  const asked: Array<Record<string, unknown>> = []
  const continued: unknown[] = []
  const performed = new Set<string>()
  let loseAnswer = false
  const { useCodevalancheSessionRecovery } = loadWholeModule("app/studio/_components/containers/useCodevalancheSessionRecovery.ts", {
    react: host.react,
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts": {
      codevalancheRouteFetchWithin: () => async (url: string, init: { method: string; body?: string }) => {
        if (init.method === "GET") {
          const run = { runId: record.runId, workspaceRoot: "synthetic", observedStatus: "unknown", correlationId: null }
          return Response.json({
            ok: true, configured: true,
            load: { state: "loaded", source: "current", degraded: [], snapshot: { schemaVersion: 1, revision: 1, savedAt: "2026-12-23T10:00:00.000Z", writerId: "w", project: null, conversationId: record.conversationId, draft: null, run } },
            plan: { run: { runId: record.runId, status: "interrupted", disposition: "interrupted", liveness: "worker_dead", availableActions: ["continue_safely", "review_changes", "end_run"] } },
          })
        }
        assert.match(url, /\/session-recovery\/continue$/u)
        const body = JSON.parse(init.body ?? "{}")
        asked.push(body)
        if (body.runId !== record.runId) return Response.json({ ok: false, error: "recovery_run_changed" }, { status: 409 })
        const key = `${body.runId}:${body.resumeToken}`
        const state = performed.has(key) ? "already_performed" : "performed"
        if (state === "performed") { performed.add(key); continued.push(body.runId) }
        if (loseAnswer) { loseAnswer = false; throw new Error("fetch failed") }
        return Response.json({ ok: true, state })
      },
    },
  })
  const before = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() })
  t.after(() => {
    host.dispose()
    if (before) Object.defineProperty(globalThis, "window", before)
    else delete (globalThis as { window?: unknown }).window
  })
  const render = () => host.render(() => useCodevalancheSessionRecovery())
  return {
    record, asked, continued,
    loseNextAnswer: () => { loseAnswer = true },
    async shown() { render(); await settle(); return render() },
  }
}

test("Continue names the run on screen and never starts the one autosave moved to", async (t) => {
  const view = mount(t)
  const notice = await view.shown()
  assert.equal(notice.state.report.runId, "run_a")
  // The person opens the other conversation; autosave points the record at its run.
  Object.assign(view.record, { runId: "run_b", conversationId: "chat_b" })
  await Promise.all([notice.runAction("continue_safely"), notice.runAction("continue_safely")])
  assert.deepEqual(view.asked.map((body) => body.runId), ["run_a", "run_a"])
  assert.deepEqual(view.continued, [], "nothing ran")
  // The notice was read again: it now shows, and can continue, the other run.
  const reread = await view.shown()
  assert.equal(reread.state.report.runId, "run_b")
  assert.equal(reread.notice.messageKey, "studio.session.recovery.interrupted")
  await reread.runAction("continue_safely")
  assert.deepEqual(view.continued, ["run_b"])
})

test("with nothing moved, a double click and a retry after a lost answer continue the run once", async (t) => {
  const view = mount(t)
  const notice = await view.shown()
  view.loseNextAnswer()
  await notice.runAction("continue_safely")
  const failed = await view.shown()
  assert.equal(failed.notice.messageKey, "studio.session.recovery.resumeFailed")
  await Promise.all([failed.runAction("continue_safely"), failed.runAction("continue_safely")])
  assert.deepEqual(view.continued, ["run_a"])
  assert.equal((await view.shown()).notice.messageKey, "studio.session.recovery.resumed")
})
