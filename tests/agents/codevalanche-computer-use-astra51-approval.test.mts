import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version, type CodevalancheComputerUseApplication, type CodevalancheComputerUseResponseEnvelope } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { readCodevalancheWorkspaceComputerUseSession } from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

let serial = 0
function fixture(owner?: { runId: string; workspaceId: string }) {
  const runId = owner?.runId ?? `astra51-run-${++serial}`, workspaceId = owner?.workspaceId ?? `astra51-workspace-${serial}`
  const app: CodevalancheComputerUseApplication = {
    id: "app", displayName: "Document editor", identity: { canonicalId: "editor", digest: "a".repeat(64) }, isRunning: true,
    windows: [{ id: "window", appId: "app", title: "Document", bounds: { x: 0, y: 0, width: 200, height: 100 }, scaleFactor: 1, controlTier: "full" }],
  }
  const writes: unknown[] = []
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let hold = false
  const runtime = createCodevalancheDesktopComputerUseRuntime({ env: {}, readSettingsEnabled: async () => true, readRemoteKillSwitch: () => false,
    host: { async stop() {}, async request(envelope) {
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) => ({ protocolVersion: version, requestId: envelope.requestId, response })
      if (envelope.request.type === "list_apps") return reply({ type: "apps", apps: [structuredClone(app)] })
      if (envelope.request.type === "begin_session") return reply({ type: "error", error: { code: "app_approval_required", message: "Approval needed", retryable: true } })
      if (envelope.request.type === "upsert_rule") {
        writes.push(structuredClone(envelope.request.rule)); entered.resolve()
        if (hold) await release.promise
        return reply({ type: "rule_updated", rule: envelope.request.rule as never, activeSessionIds: [], invalidatedSessionIds: [] })
      }
      throw new Error(`Unexpected request ${envelope.request.type}`)
    } },
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  const request = (type: string) => runtime.host.request({ protocolVersion: version, requestId: `${type}-${serial}`, runId, turnId: "turn", request: type === "begin_session"
    ? { type, appId: "app", windowId: "window", grantId: "reused-grant" } : { type } })
  const pending = () => readCodevalancheWorkspaceComputerUseSession(workspaceId)?.pendingDecision?.nonce
  async function park() {
    const previous = pending()
    const result = request("begin_session")
    for (let n = 0; n < 100; n++) {
      await new Promise<void>(r => setImmediate(r))
      if (pending() && (pending() !== previous || n === 99)) return { result, nonce: pending()! }
    }
    throw new Error("Approval was not published")
  }
  return { app, runtime, runId, workspaceId, writes, request, park, entered, release, hold: () => { hold = true }, decide: (nonce: string, decision: "allow_once" | "deny" = "allow_once") => runtime.decideAppAccess({ workspaceId, nonce, decision }), cleanup: () => runtime.endRun(runId) }
}

test("an old UI answer cannot authorize a replacement request reusing its grant id", async () => {
  const f = fixture()
  try {
    await f.request("list_apps")
    const first = await f.park(), second = await f.park()
    assert.equal((await first.result).response.type, "error")
    const replay = await f.decide(first.nonce).then(() => false, () => true)
    assert.equal(replay, true, "the old nonce must be rejected before a native grant write")
    assert.equal(f.writes.length, 0)
    assert.notEqual(second.nonce, first.nonce)
    await f.decide(second.nonce, "deny")
    assert.equal((await second.result).response.type, "error")
  } finally { await f.cleanup() }
})

test("two simultaneous answers to one approval dispatch at most one grant mutation", async () => {
  const f = fixture()
  try {
    await f.request("list_apps")
    const p = await f.park()
    f.hold()
    const first = f.decide(p.nonce)
    await f.entered.promise
    const second = f.decide(p.nonce).then(() => false, () => true)
    // Both calls have crossed any immediate await before releasing the transport.
    await new Promise<void>(r => setImmediate(r))
    assert.equal(f.writes.length, 1)
    f.release.resolve()
    await first
    assert.equal(await second, true)
    await p.result
  } finally { f.release.resolve(); await f.cleanup() }
})

test("an approval displayed for one executable cannot grant a refreshed replacement identity", async () => {
  const f = fixture()
  try {
    await f.request("list_apps")
    const p = await f.park()
    f.app.identity = { canonicalId: "editor", digest: "b".repeat(64) }
    const rejected = await f.decide(p.nonce).then(() => false, () => true)
    assert.equal(rejected, true)
    assert.equal(f.writes.length, 0, "never write approval for an identity the person did not see")
    await f.cleanup(); await p.result
  } finally { await f.cleanup() }
})

test("a begin without prior discovery still binds the displayed approval to the original identity", async () => {
  const f = fixture()
  try {
    const p = await f.park()
    f.app.identity = { canonicalId: "editor", digest: "c".repeat(64) }
    const rejected = await f.decide(p.nonce).then(() => false, () => true)
    assert.equal(rejected, true)
    assert.equal(f.writes.length, 0)
    await f.cleanup(); await p.result
  } finally { await f.cleanup() }
})

test("a restarted runtime refuses the old window's answer even when the run and grant ids are replayed", async () => {
  const old = fixture()
  const first = await old.park()
  const fresh = fixture({ runId: old.runId, workspaceId: old.workspaceId })
  const second = await fresh.park()
  try {
    const rejected = await fresh.decide(first.nonce).then(() => false, () => true)
    assert.equal(rejected, true)
    assert.equal(fresh.writes.length, 0)
    assert.notEqual(second.nonce, first.nonce)
    assert.equal(fresh.runtime.readSnapshot().activeSession, null)
    await fresh.decide(second.nonce, "deny")
    await second.result
  } finally { await fresh.cleanup(); await old.cleanup(); await first.result }
})
