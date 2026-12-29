// 1.1.69.5 (Maintainer, 16 Nov 2026 09:05Z): the permission picked while an agent works takes
// effect as each CLI does it. Measured on Claude Code 2.1.325: `set_permission_mode` on the
// running session answers `success` at once (Shift+Tab in the terminal). Codex documents
// `thread/settings/update` as "for future turns without affecting the running turn"; the run
// answers whether a pick applied now (Full: the app answers the turn's questions) or next.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { withAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

const claude = (value: string) => ({ contractId: "claude-code", value, native: { permissionMode: value } })
const codex = (value: string) => ({ contractId: "codex", value, native: { permissions: value } })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test("n11695_perm_a_claude_pick_while_working_reaches_the_running_session", async t => {
  const sent: Array<{ url: string; body: unknown }> = [], reports: unknown[] = [], kept: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return Response.json({ ok: true, applied: "live", runId: "run-1" })
  })
  withAgentChatLiveNativePermission(p => kept.push(p), () => "run-1", r => reports.push(r))(claude("bypassPermissions"))
  await tick(); await tick()
  assert.deepEqual(kept, [claude("bypassPermissions")], "the composer keeps it for the next message too")
  assert.deepEqual(sent, [{ url: "/api/codevalanche-desktop/agent/runs/run-1/permission-mode", body: { permission: claude("bypassPermissions") } }])
  assert.deepEqual(reports, [{ setting: "permission", applied: "live" }])
})

test("n11695_perm_a_refused_claude_switch_says_next_message", async t => {
  const reports: unknown[] = []
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, applied: "next_turn", reason: "bypass_not_launched" }))
  withAgentChatLiveNativePermission(() => {}, () => "run-1", r => reports.push(r))(claude("bypassPermissions"))
  await tick(); await tick()
  assert.deepEqual(reports, [{ setting: "permission", applied: "next_turn" }])
})

test("n11695_perm_a_codex_pick_while_working_goes_to_the_run_which_decides", async t => {
  const sent: Array<{ url: string; body: unknown }> = [], reports: unknown[] = []
  // The provider decides. The HTTP handler binds every result to its run and
  // only includes a reason when the pick was deferred.
  const answers = [{ ok: true, runId: "run-2", applied: "live" }, { ok: true, runId: "run-2", applied: "next_turn", reason: "harness_applies_next_turn" }]
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return Response.json(answers.shift())
  })
  const pick = withAgentChatLiveNativePermission(() => {}, () => "run-2", r => reports.push(r))
  pick(codex(":danger-full-access")); pick(codex(":read-only"))
  await tick(); await tick(); await tick(); await tick()
  assert.deepEqual(sent.map(s => s.body), [{ permission: codex(":danger-full-access") }, { permission: codex(":read-only") }])
  assert.deepEqual(reports, [{ setting: "permission", applied: "live" }, { setting: "permission", applied: "next_turn" }],
    "Show the two decisions in receipt order, independent of the requested mode")
})

test("a stale or contradictory live answer cannot confirm the current selection", async t => {
  const reports: unknown[] = []
  const replies = [
    { ok: true, applied: "live", reason: "app_answers_as_full" },
    { ok: true, applied: "live", runId: "different" },
    { ok: true, applied: "live", runId: "current", reason: "run_not_live" },
  ]
  t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()))
  const pick = withAgentChatLiveNativePermission(() => {}, () => "current", r => reports.push(r))
  for (let i = 0; i < 3; i++) { pick(claude("plan")); await tick(); await tick() }
  assert.equal(replies.length, 0)
  assert.deepEqual(reports, Array.from({ length: 3 }, () => ({ setting: "permission", applied: "next_turn" })))
})

test("n11695_perm_quick_claude_picks_reach_the_session_in_order", async t => {
  const order: string[] = [], answers: Array<() => void> = []
  t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => new Promise<Response>(resolve => {
    order.push(JSON.parse(String(init?.body)).permission.value)
    answers.push(() => resolve(Response.json({ ok: true, applied: "live" })))
  }))
  const pick = () => withAgentChatLiveNativePermission(() => {}, () => "run-3")
  pick()(claude("plan")); pick()(claude("acceptEdits"))
  await tick()
  assert.deepEqual(order, ["plan"], "the second waits for the first's answer")
  answers[0](); await tick(); await tick()
  assert.deepEqual(order, ["plan", "acceptEdits"])
  answers[1](); await tick()
})

test("n11695_perm_no_working_run_sends_nothing", async t => {
  const sent: unknown[] = [], reports: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: string) => { sent.push(url); return Response.json({ ok: true }) })
  withAgentChatLiveNativePermission(() => {}, () => null, r => reports.push(r))(claude("plan"))
  await tick()
  assert.deepEqual([sent, reports], [[], []])
})
