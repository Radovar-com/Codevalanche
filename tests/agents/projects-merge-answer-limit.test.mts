/**
 * A merge or its undo runs the owner's git hooks inside the request. The page
 * waits for the engine's answer as long as the engine lets a hook run; it does
 * not say "failed" about a merge that is still being made.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { requestCodevalancheStudioProjectsAction } from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"

const source = readFileSync(new URL("../../desktop/native/rust/codevalanche-missions/src/merge.rs", import.meta.url), "utf8")
const hookLimitMs = Number(/pub const HOOK_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/.exec(source)?.[1]) * 1000

const remote = readFileSync(new URL("../../desktop/native/rust/codevalanche-missions/src/remote.rs", import.meta.url), "utf8")
const fetchLimitMs = Number(/const FETCH_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/.exec(remote)?.[1]) * 1000

/** What the page gets when the engine answers after `answerMs`. */
async function outcome(t: test.TestContext, body: Record<string, unknown>, answerMs: number, options?: { background?: boolean }) {
  assert.ok(answerMs > 0, "the engine's limit was read")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    setTimeout(() => resolve(Response.json({ ok: true, state: {} })), answerMs)
  }))
  const asked = requestCodevalancheStudioProjectsAction("w", body, options).then(() => "answered", (error: { code?: string }) => error.code)
  t.mock.timers.tick(answerMs)
  return asked
}

for (const taskAction of ["merge_undo", "merge_retry", "merge_again", "merge_with", "merge_without", "merge_deliver", "merge_this"])
  test(`${taskAction}: the page is still there when five slow hooks end`, async t => {
    assert.equal(await outcome(t, { action: "task", taskAction, assignmentId: "a" }, 5 * hookLimitMs), "answered")
  })

test("start_plan: the page is still there when the engine gives up on a silent remote and starts the agents", async t => {
  assert.equal(await outcome(t, { action: "start_plan", planId: "p" }, fetchLimitMs + 1_000), "answered")
})

test("control: a question the page asks by itself still ends at the read limit", async t => {
  assert.equal(await outcome(t, { action: "plan_options" }, fetchLimitMs + 1_000, { background: true }), "native_request_timeout")
})

test("control: an action that runs no hook still ends at the page's limit", async t => {
  assert.equal(await outcome(t, { action: "set_budget", budget: null }, hookLimitMs), "native_request_timeout")
})
