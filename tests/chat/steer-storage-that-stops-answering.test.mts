import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { IndexedDbSteerClientStorage } = await import("../../lib/agent/codevalancheSteerClientIndexedDb.ts")

/** The browser's database as WebKitGTK left it after a restart: it opens (or not) and no transaction ever ends. */
function frozenDatabase({ opens = true } = {}) {
  const seen = { transactions: 0, aborted: 0, answerOpen: () => {} }
  const db = { close() {}, transaction: (_store: string, _mode: string, options?: { durability: string }) => {
    seen.transactions += 1
    return { durability: options?.durability, abort() { seen.aborted += 1 },
      objectStore: () => ({ get: () => ({}), index: () => ({ openCursor: () => ({}) }) }) }
  } }
  const factory = { open: () => {
    const request = { result: db } as { result: typeof db; onsuccess?: () => void }
    seen.answerOpen = () => request.onsuccess?.()
    if (opens) queueMicrotask(seen.answerOpen)
    return request
  } }
  return { seen, storage: new IndexedDbSteerClientStorage({ indexedDB: factory as unknown as IDBFactory, timeoutMs: 20 }) }
}
Object.assign(globalThis, { IDBKeyRange: { bound: () => ({}) } })

const identity = { authorityKey: "authority", tenantId: "tenant", userId: "owner", workspaceId: "workspace", conversationId: "conversation",
  runId: "run", turnId: null, harnessId: "codex", driverId: "codex", accountKey: "account", modelId: "model" }
function openWindow(storage: InstanceType<typeof IndexedDbSteerClientStorage>) {
  const requests: unknown[] = []
  const runtime = createAgentChatSteerUiRuntime({ storage, fetchImpl: (async (_url: unknown, options: { body: string }) => {
    requests.push(JSON.parse(options.body))
    return Response.json({ ok: false }, { status: 503 })
  }) as unknown as typeof fetch, current: () => ({ identity, conversationKey: "workspace:conversation", canUseRun: () => true,
    captureContent: () => ({ revision: "content", isContentCurrent: () => true }), readComposer: () => ({ agentPrompt: "", localEntries: [] }),
    project() {}, changePrompt() {}, rememberPending() {}, forgetPending() {}, onUnknown() {} }) })
  return { runtime, requests }
}

test("a transaction that never ends is undone and answered as failed", async () => {
  const { seen, storage } = frozenDatabase()
  await assert.rejects(storage.read("key"), /steer_client_storage_timeout/)
  assert.deepEqual([seen.transactions, seen.aborted], [1, 1])
})

test("a database that opens too late starts no write nobody waits for", async () => {
  const { seen, storage } = frozenDatabase({ opens: false })
  await assert.rejects(storage.change("key", () => { throw new Error("must not run") }), /steer_client_storage_timeout/)
  seen.answerOpen()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(seen.transactions, 0)
})

test("a message the frozen database could not keep goes to the queue instead of standing as sent", async () => {
  const { storage } = frozenDatabase()
  const { runtime, requests } = openWindow(storage)
  // The conversation just opened: its recovery waits for the same database, and the message waits behind it.
  const recovery = runtime.recover().catch(() => undefined)
  const attempt = { runId: "run", messageId: "message", message: "Words sent while the agent works" }
  assert.equal(await runtime.submit(attempt), "refused")
  await recovery
  assert.equal(requests.length, 0, "it never reached the agent, so the queue cannot double it")
  // The same identity handed over a second time may be known elsewhere: never a definite refusal.
  assert.equal(await runtime.submit(attempt), "indeterminate")
  runtime.dispose()
})
