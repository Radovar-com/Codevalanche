import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { renderSessionRecovery } from "../../scripts/contracts/render-session-recovery.mjs"

const route = "/api/codevalanche-desktop/session-recovery"
const run = { runId: "first", workspaceRoot: "synthetic", observedStatus: "unknown", correlationId: null }
const snapshot = {
  schemaVersion: 1, revision: 1, savedAt: "2026-01-02T03:04:05.000Z", writerId: "w",
  conversationId: "chat", project: null, draft: null, run,
}
const report = {
  runId: "first", status: "interrupted", disposition: "interrupted", liveness: "worker_dead",
  availableActions: ["continue_safely", "review_changes", "end_run"],
}
const clean = { runId: null, disposition: "clean", availableActions: [] }
const load = { state: "loaded", source: "current", degraded: [], snapshot }
const valid = { ok: true, configured: true, load, plan: { run: report } }
const plan = changes => ({ ...valid, plan: { run: { ...report, ...changes } } })
const stored = changes => ({ ...valid, load: { ...load, ...changes } })
const json = (body, status = 200) => () => Response.json(body, { status })

// Schedule the production hook with synthetic replies. No real network, browser or persistent state.
let current
const react = Object.fromEntries(Object.keys(createHookHost().react).map(key => [key, (...args) => current.react[key](...args)]))
const { useCodevalancheSessionRecovery } = loadWholeModule("app/studio/_components/containers/useCodevalancheSessionRecovery.ts", {
  react,
  "../../../../lib/client-runtime/codevalancheRouteRequest.ts": {
    codevalancheRouteFetchWithin: () => (url, init) => current.fetch(url, init),
  },
})

function mount(t, read, action) {
  const host = createHookHost()
  const calls = []
  current = {
    react: host.react,
    fetch(url, init) {
      calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) })
      return init.method === "GET" ? read() : action()
    },
  }
  const before = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true })
  t.after(() => {
    host.dispose()
    current = undefined
    if (before) Object.defineProperty(globalThis, "window", before)
    else delete globalThis.window
  })
  const render = () => host.render(() => useCodevalancheSessionRecovery({ enabled: false }))
  return { render, calls }
}

for (const [label, body, status] of [
  ["missing configured", { ok: true }],
  ["non-boolean configured", { ok: true, configured: 0 }],
  ["data on disabled reply", { ...valid, configured: false }],
  ["string success", { ...valid, ok: "true" }],
  ["contradictory failure", { ...valid, error: "read_failed" }],
  ["contradictory code", { ...valid, code: "read_failed" }],
  ["contradictory error code", { ...valid, errorCode: "read_failed" }],
  ["failed transport", valid, 503],
  ["partial success", valid, 206],
  ["wrong report", plan({ runId: "other" })],
  ["wrong pointer", { ...valid, plan: { run: report, runPointerMatchesReport: false } }],
  ["different action sets", { ...valid, plan: { run: report, availableActions: [] } }],
  ["unknown disposition", plan({ disposition: "available" })],
  ["live worker offering continue", plan({ liveness: "worker_live" })],
  ["pending offering continue", plan({ disposition: "pending" })],
  ["duplicate action", plan({ availableActions: ["end_run", "end_run"] })],
  ["missing load", { ok: true, configured: true, plan: { run: report } }],
  ["missing report", { ...valid, plan: {} }],
  ["invalid snapshot", stored({ snapshot: { ...snapshot, revision: -1 } })],
  ["empty load carrying snapshot", stored({ state: "empty" })],
  ["wrong generation", stored({ source: "previous" })],
  ["unreadable pointer", stored({ snapshot: { ...snapshot, run: {} } })],
  ["malformed JSON", undefined],
]) test("Session recovery keeps autosave disabled for " + label, async t => {
  const { render, calls } = mount(t, body ? json(body, status) : () => new Response("{"))
  const before = render()
  assert.equal(await before.refresh(), false)
  assert.equal(render().hasRead, false)
  assert.equal(render().state, before.state)
  assert.deepEqual(calls, [{ url: route, method: "GET", body: undefined }])
})

for (const [label, body, disposition, expectedId] of [
  ["current", valid, "interrupted", "first"],
  ["previous", stored({ state: "recovered", source: "previous", reason: "current_missing" }), "interrupted", "first"],
  ["unconfigured", { ok: true, configured: false, reason: "user_data_root_not_configured" }, null, null],
  ["empty", { ...valid, load: { state: "empty" }, plan: { run: clean } }, "clean", null],
  ["corrupt", { ...valid, load: { state: "corrupt", reason: "current_refused", previousReason: "previous_missing" }, plan: { run: clean } }, "clean", null],
  ["pending", plan({ disposition: "pending", availableActions: [] }), "pending", "first"],
  ["legacy unknown", plan({ disposition: "unknown", availableActions: ["review_changes", "end_run"] }), "unknown", "first"],
  ["still running", plan({ disposition: "still_running", liveness: "worker_live", availableActions: ["review_changes", "end_run"] }), "still_running", "first"],
  ["legacy notice", plan({ liveness: undefined, disposition: "clean", availableActions: [] }), "clean", "first"],
  ["degraded draft", stored({ snapshot: { ...snapshot, draft: { body: 42 } }, degraded: ["project_unreadable"] }), "interrupted", "first"],
]) test("Session recovery accepts " + label + " without losing independent pointers", async t => {
  const { render } = mount(t, json(body))
  assert.equal(await render().refresh(), true)
  assert.equal(render().hasRead, true)
  assert.equal(render().disposition, disposition)
  assert.equal(render().recoveredRun?.runId ?? null, expectedId)
  if (label === "degraded draft") {
    assert.equal(render().state.snapshot.conversationId, "chat")
    assert.deepEqual(render().state.degraded, ["project_unreadable", "draft_unreadable"])
  }
})

test("Session recovery refresh preserves a displayed snapshot if the next report is foreign", async t => {
  let reply = valid
  const { render } = mount(t, () => Response.json(reply))
  assert.equal(await render().refresh(), true)
  const { state } = render()
  reply = plan({ runId: "other" })
  assert.equal(await render().refresh(), false)
  assert.equal(render().state, state)
})

const performed = { ok: true, state: "performed" }
const stopped = { ok: true, inventoryScope: "worker_and_descendants", outcome: { state: "stopped", escalatedToKill: false } }
for (const [label, body, status, expected] of [
  ["performed", performed, 200, "resumed"],
  ["already performed", { ok: true, state: "already_performed" }, 200, "resumed"],
  ["claim", { ok: true, state: "uncertain", claimedAt: "" }, 200, "resume_uncertain"],
  ["missing claim", { ok: true, state: "uncertain" }, 200, "resume_failed"],
  ["rejected receipt", { ...performed, result: { ok: false } }, 200, "resume_failed"],
  ["failed transport", performed, 503, "resume_failed"],
  ["success and error", { ...performed, error: "recovery_run_changed" }, 200, "resume_failed"],
  ["verified end", stopped, 200, "stopped"],
  ["partial end", stopped, 206, "stop_failed"],
  ["missing escalation", { ...stopped, outcome: { state: "stopped" } }, 200, "stop_failed"],
  ["missing inventory", { ...stopped, inventoryScope: null }, 200, "stop_unverified"],
  ["contradictory inventory", { ...stopped, inventoryUnavailableReason: "unavailable" }, 200, "stop_unverified"],
  ["worker only", { ...stopped, inventoryScope: "worker_lease_only" }, 200, "stop_unverified"],
  ["unverified end", { ...stopped, outcome: { state: "stop_unverified", reason: "unknown", undetermined: [] } }, 200, "stop_unverified"],
]) test("Session recovery action settles " + label + " and rereads the displayed run", async t => {
  const { render, calls } = mount(t, json(valid), json(body, status))
  await render().refresh()
  const resume = !body.outcome
  await render().runAction(resume ? "continue_safely" : "end_run")
  assert.equal(render().state.phase, expected)
  assert.deepEqual(calls.map(x => x.method), ["GET", "POST", "GET"])
  assert.equal(calls[1].url, route + (resume ? "/continue" : "/end-run"))
  if (resume) {
    assert.equal(calls[1].body.runId, "first")
    assert.match(calls[1].body.resumeToken, /^resume_/u)
  } else assert.deepEqual(calls[1].body, {})
})

test("Session recovery rejects one-sided changes to native operations, loads, actions and stop evidence", () => {
  const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
  const output = renderSessionRecovery(read)
  assert.ok(output.includes("readSessionRecovery"))
  for (const [file, fragment] of [
    ["http", "/session-recovery/end-run"], ["http", "/session-recovery/continue"], ["http", 'body["resumeToken"]'],
    ["recovery_snapshot", '"state":"empty"'], ["recovery_snapshot", '"source":"previous"'],
    ["recovery_snapshot", '"state":"loaded"'], ["recovery_snapshot", '"previousReason"'],
    ["recovery_api", 'configured: wire::Yes'], ["recovery_api", 'report["runId"] = json!(id)'],
    ["recovery_api", "escalated_to_kill: bool"], ["recovery_api", 'response["inventoryScope"]'],
    ["recovery_api", "if run_id != shown_run_id"], ["recovery", '"state":"performed"'],
    ["recovery", '"state":"already_performed"'], ["recovery", '"state":"uncertain"'],
    ["recovery_report", '"continue_safely"'], ["recovery_report", '"runPointerMatchesReport"'],
  ]) {
    const path = "desktop/native/rust/codevalanche-projects/src/" + file + ".rs"
    assert.ok(read(path).includes(fragment), fragment)
    assert.throws(() => renderSessionRecovery(name => name === path ? read(name).replaceAll(fragment, "changed") : read(name)),
      /Session recovery/u, fragment)
  }
})
