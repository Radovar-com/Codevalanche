import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { withAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

const permission = (value: string) => ({ contractId: "claude-code" as const, value, native: { permissionMode: value } })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

// 1.1.69.5 (Maintainer, 16 Nov 2026): a Claude Code pick while a run works now reaches the running
// session, as Shift+Tab does in its terminal (tests/chat/n11695-live-permission-mid-run.test.mts).
// Before, B-PERM-04 kept the admitted turn's permission immutable; these keep its order guarantees.
test("B-PERM-04: rerendered pickers reach the run in the order they were picked", async () => {
  const originalFetch = globalThis.fetch
  const requests: Array<{ mode: string; answer: (response: Response) => void }> = []
  const reports: unknown[] = []
  globalThis.fetch = ((_url, options) => new Promise<Response>(answer => {
    requests.push({ mode: JSON.parse(String(options?.body)).permission.value, answer })
  })) as typeof fetch
  try {
    // A new handler per render is the real container's calling convention.
    withAgentChatLiveNativePermission(() => {}, () => "perm-order-A", value => reports.push(value))(permission("plan"))
    withAgentChatLiveNativePermission(() => {}, () => "perm-order-A", value => reports.push(value))(permission("acceptEdits"))
    await tick()
    assert.deepEqual(requests.map(r => r.mode), ["plan"], "the second waits for the first's answer")
    requests[0].answer(Response.json({ ok: true, applied: "live", runId: "perm-order-A" })); await tick(); await tick()
    assert.deepEqual(requests.map(r => r.mode), ["plan", "acceptEdits"])
    requests[1].answer(Response.json({ ok: true, applied: "live", runId: "perm-order-A" })); await tick(); await tick()
    assert.deepEqual(reports, [{ setting: "permission", applied: "live" }, { setting: "permission", applied: "live" }])
  } finally { globalThis.fetch = originalFetch }
})

test("B-PERM-04 controls: serial picks preserve order; no running run sends nothing; refusals never report live", async () => {
  const originalFetch = globalThis.fetch
  const sent: string[] = [], reports: unknown[] = []
  globalThis.fetch = (async (_url, options) => {
    sent.push(JSON.parse(String(options?.body)).permission.value)
    return Response.json(sent.length === 1 ? { ok: true, applied: "live", runId: "perm-order-controls" } : { ok: false, applied: "next_turn" })
  }) as typeof fetch
  try {
    let run: string | null = null
    const pick = withAgentChatLiveNativePermission(() => {}, () => run, value => reports.push(value))
    pick(permission("plan"))
    assert.deepEqual(sent, [])
    run = "perm-order-controls"
    pick(permission("plan")); await tick(); await tick()
    pick(permission("acceptEdits")); await tick(); await tick()
    assert.deepEqual(sent, ["plan", "acceptEdits"])
    assert.deepEqual(reports, [{ setting: "permission", applied: "live" }, { setting: "permission", applied: "next_turn" }])
  } finally { globalThis.fetch = originalFetch }
})

test("a Claude Code pick after the turn ended goes to the last run, which may still wait in the background, without a note", async () => {
  const originalFetch = globalThis.fetch
  const sent: string[] = [], reports: unknown[] = []
  globalThis.fetch = (async (url, options) => {
    sent.push(`${String(url).includes("perm-last-run")} ${JSON.parse(String(options?.body)).permission.value}`)
    return Response.json({ ok: true, applied: "live", runId: "perm-last-run" })
  }) as typeof fetch
  try {
    let last: string | null = null
    const pick = withAgentChatLiveNativePermission(() => {}, () => null, value => reports.push(value), () => last)
    pick(permission("default")); await tick()
    last = "perm-last-run"
    pick({ contractId: "codex", value: ":read-only", native: {} } as never); await tick()
    assert.deepEqual(sent, [])
    pick(permission("default")); await tick(); await tick()
    assert.deepEqual(sent, ["true default"])
    assert.deepEqual(reports, [], "no turn runs, so nothing is said about one")
  } finally { globalThis.fetch = originalFetch }
})

test("B-PERM-04 controls: unrelated runs do not block each other", async () => {
  const originalFetch = globalThis.fetch
  const requests: Array<{ url: string; answer: (response: Response) => void }> = []
  globalThis.fetch = ((url, _options) => new Promise<Response>(answer => { requests.push({ url: String(url), answer }) })) as typeof fetch
  try {
    withAgentChatLiveNativePermission(() => {}, () => "perm-order-independent-A")(permission("plan"))
    withAgentChatLiveNativePermission(() => {}, () => "perm-order-independent-B")(permission("acceptEdits"))
    await tick()
    assert.equal(requests.length, 2, "a run's pending answer never holds another run's pick")
    for (const request of requests) request.answer(Response.json({ ok: true, applied: "live", runId: request.url.split("/").at(-2) }))
    await tick()
  } finally { globalThis.fetch = originalFetch }
})
