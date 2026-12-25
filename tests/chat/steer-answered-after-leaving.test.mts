// A message sent into a turn that is just ending, and the person opens another conversation before its answer comes.
// Leaving closed the saved sends at once, so a refusal could no longer be saved: the message read as "maybe sent",
// and its words were neither with the agent, nor in the queue, nor back in the box.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { IndexedDbSteerClientStorage } = await import("../../lib/agent/codevalancheSteerClientIndexedDb.ts")

/** A browser database over one Map: a closed connection takes no further transaction, one under way ends. */
function database() {
  const rows = new Map<string, any>(), seen = { closed: 0 }
  const connect = () => {
    let open = true
    return { close() { if (open) seen.closed += 1; open = false }, transaction(_store: string, _mode: string, options?: { durability: string }) {
      if (!open) throw new Error("InvalidStateError")
      const tx: any = { durability: options?.durability, abort() { tx.onabort?.() } }
      const request = (read: () => unknown) => {
        const asked: any = {}
        setImmediate(() => { asked.result = read(); asked.onsuccess?.(); setImmediate(() => tx.oncomplete?.()) })
        return asked
      }
      tx.objectStore = () => ({ get: (key: string) => request(() => structuredClone(rows.get(key))),
        put: (row: any) => { rows.set(row.key, structuredClone(row)) }, delete: (key: string) => request(() => { rows.delete(key) }),
        index: () => ({ openCursor: () => request(() => null) }) })
      return tx
    } }
  }
  const factory = { open: () => { const request: any = { result: connect() }; queueMicrotask(() => request.onsuccess?.()); return request } }
  return { rows, seen, storage: new IndexedDbSteerClientStorage({ indexedDB: factory as unknown as IDBFactory, timeoutMs: 2_000 }) }
}
Object.assign(globalThis, { IDBKeyRange: { bound: () => ({}) } })

const identity = { authorityKey: "actor", tenantId: "tenant", userId: "user", workspaceId: "workspace_A", conversationId: "conversation_A", runId: "run_A",
  turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model_A" }
const attempt = { runId: "run_A", messageId: "intent_A", message: "Words sent as the turn ends" }

function openConversation(t: TestContext, phase: "accepted" | "refused") {
  const { rows, seen, storage } = database(), posted: string[] = []
  let onScreen = true, answer = () => {}, asked = () => {}
  const reached = new Promise<void>(resolve => { asked = resolve }), held = new Promise<void>(resolve => { answer = resolve })
  const runtime = createAgentChatSteerUiRuntime({ storage, isScopeCurrent: () => onScreen, fetchImpl: (async (_url: unknown, options: { body: string }) => {
    const body = JSON.parse(options.body)
    posted.push(body.action)
    asked()
    await held
    const receipt: any = sol02Receipt("run_A", body.messageId, body.message, {})
    if (phase === "refused") Object.assign(receipt, { phase, projection: "pending", native: null, refusal: "run_not_live" })
    return Response.json({ ok: phase === "accepted", receipt })
  }) as unknown as typeof fetch, current: () => ({ identity, conversationKey: "workspace_A:conversation_A", canUseRun: () => true,
    captureContent: () => ({ revision: "content", isContentCurrent: () => true }), readComposer: () => ({ agentPrompt: "", localEntries: [] }),
    project() {}, changePrompt() {}, rememberPending() {}, forgetPending() {}, onUnknown() {} }) })
  const leave = () => { onScreen = false; runtime.dispose() }
  t.after(() => { answer(); leave() })
  return { runtime, posted, rows, seen, leave, reached, answer }
}
const saved = (rows: Map<string, any>) => [...rows.values()].map(row => row.phase)

test("the turn refuses the message after the person left: a definite refusal, so its words go back", { timeout: 10_000 }, async t => {
  const chat = openConversation(t, "refused"), sent = chat.runtime.submit(attempt)
  await chat.reached
  chat.leave(); chat.answer()
  assert.equal(await sent, "refused")
  assert.deepEqual([chat.posted, saved(chat.rows)], [["deliver"], ["refused"]])
})
test("the turn takes the message after the person left: delivered, and saved as such", { timeout: 10_000 }, async t => {
  const chat = openConversation(t, "accepted"), sent = chat.runtime.submit(attempt)
  await chat.reached
  chat.leave(); chat.answer()
  assert.equal(await sent, "delivered")
  assert.deepEqual([chat.posted, saved(chat.rows)], [["deliver"], ["accepted"]])
})
test("the person leaves at any moment before the message goes out: it did not go, and nothing says it may have", { timeout: 20_000 }, async t => {
  let stoppedBefore = 0
  for (let turns = 0; turns < 40; turns += 1) await t.test(`${turns} turns after Send`, async t => {
    const chat = openConversation(t, "refused"), sent = chat.runtime.submit(attempt)
    for (let turn = 0; turn < turns; turn += 1) await new Promise(resolve => setImmediate(resolve))
    chat.leave(); chat.answer()
    if (!chat.posted.length) stoppedBefore += 1
    assert.equal(await sent, "refused")
    assert.ok(saved(chat.rows).every(phase => phase === "withdrawn" || phase === "refused"), `saved as ${saved(chat.rows)}`)
  })
  assert.ok(stoppedBefore > 3, "the case covers the moments before the request")
})
test("leaving closes the saved sends once nothing is on its way", { timeout: 10_000 }, async t => {
  const chat = openConversation(t, "refused"), sent = chat.runtime.submit(attempt)
  await chat.reached
  chat.leave()
  assert.equal(chat.seen.closed, 0)
  chat.answer(); await sent
  for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(chat.seen.closed, 1)
})
