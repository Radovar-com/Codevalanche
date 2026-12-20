import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { chromium } from "playwright"
import ts from "typescript"
import { SteerReceiptSchema, steerBodyHash, steerIntentKey } from "../../lib/agent/codevalancheSteerDeliveryContracts.ts"

test("real private IndexedDB commits before dispatch, survives reload, fences aborted writes and isolates paged owners", async () => {
  const files = ["codevalancheSteerClientOutboxContract", "codevalancheSteerClientOutbox", "codevalancheSteerClientIndexedDb", "codevalancheSteerClientReceipt", "codevalancheAgentPersistedJson"]
  const scope = { tenantId: "tenant-A", userId: "user-A", workspaceId: "ws", conversationId: "conv", runId: "run", intentId: "i-1" }
  const serverReceipt = SteerReceiptSchema.parse({ format: "codevalanche.steer_receipt.v1", scope, key: steerIntentKey(scope), bodySha256: steerBodyHash("exact ș🙂"), message: "exact ș🙂",
    materials: [], attemptId: "9c348c35-9e52-4c1e-b949-0236675d40a2", phase: "accepted", createdAt: "2026-10-15T00:00:00.000Z",
    native: { harnessId: "codex", acceptedAt: "2026-10-15T00:00:01.000Z" }, refusal: null, projection: "pending" })
  let sources
  // The steer client reads its route from the generated message contract, so the page is served that module too.
  const modules = [...files.map(name => `lib/agent/${name}.ts`), "lib/generated/contracts/agent-message/index.ts"]
  try { sources = new Map(modules.map(file => ["/" + file, ts.transpileModule(readFileSync(file, "utf8"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText])) }
  catch { assert.fail("production durable IndexedDB adapter is missing") }
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext()
    await context.route("**/*", route => {
      const url = new URL(route.request().url())
      if (url.origin !== "http://localhost:38264") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>L4 private IndexedDB fixture</title>" })
      return sources.has(url.pathname) ? route.fulfill({ contentType: "text/javascript", body: sources.get(url.pathname) }) : route.abort()
    })
    const page = await context.newPage()
    await page.goto("http://localhost:38264/")
    const first = await page.evaluate(async () => {
      const { createSteerClientOutbox } = await import("/lib/agent/codevalancheSteerClientOutbox.ts")
      const { IndexedDbSteerClientStorage } = await import("/lib/agent/codevalancheSteerClientIndexedDb.ts")
      const { computeSteerClientBodyIdentity } = await import("/lib/agent/codevalancheSteerClientReceipt.ts")
      const a = new IndexedDbSteerClientStorage(), b = new IndexedDbSteerClientStorage()
      const draft = { identity: { authorityKey: "owner-A", tenantId: "tenant-A", userId: "user-A", workspaceId: "ws", conversationId: "conv", intentId: "i-1", runId: "run", turnId: null,
        harnessId: "codex", driverId: "lmstudio", accountKey: "account-A", modelId: "model-A" }, draftRevision: "r1", message: "exact ș🙂",
        bodyIdentity: await computeSteerClientBodyIdentity("exact ș🙂"), materials: [], attachmentSnapshot: null }
      let sends = 0, phaseAtSend
      const ack = { send: async record => { sends++; phaseAtSend = (await b.read(record.key)).phase; throw Error("lost ACK") },
        lookup: async () => ({ kind: "unknown", reason: "not yet known" }), inspect: async raw => raw }
      const one = createSteerClientOutbox({ storage: a, ack, isCurrent: () => true })
      const two = createSteerClientOutbox({ storage: b, ack, isCurrent: () => true })
      const record = await one.enqueue(draft)
      await Promise.all([one.deliver(record.key), two.deliver(record.key)])
      window.fixtureRecord = record
      localStorage.setItem("l4-fixture-key", record.key)
      await a.close(); await b.close()
      return { sends, phaseAtSend, record }
    })
    assert.equal(first.sends, 1)
    assert.equal(first.phaseAtSend, "inflight")
    await page.reload()
    const recovered = await page.evaluate(async serverReceipt => {
      const { createSteerClientOutbox } = await import("/lib/agent/codevalancheSteerClientOutbox.ts")
      const { IndexedDbSteerClientStorage } = await import("/lib/agent/codevalancheSteerClientIndexedDb.ts")
      const { createSteerClientReceiptPort } = await import("/lib/agent/codevalancheSteerClientReceipt.ts")
      const storage = new IndexedDbSteerClientStorage(), key = localStorage.getItem("l4-fixture-key")
      let sends = 0, lookups = 0
      const ack = createSteerClientReceiptPort({ isCurrent: () => true, transport: {
        send: async () => { sends++; throw Error("must never send") }, lookup: async () => { lookups++; return { receipt: serverReceipt } },
      } })
      const outbox = createSteerClientOutbox({ storage, ack, isCurrent: () => true })
      const before = await outbox.read(key), result = await outbox.deliver(key)
      const originalPut = IDBObjectStore.prototype.put
      let abortNext = true
      IDBObjectStore.prototype.put = function (...args) {
        const request = originalPut.apply(this, args)
        if (abortNext) { abortNext = false; request.addEventListener("success", () => this.transaction.abort(), { once: true }) }
        return request
      }
      let abortRejected = false
      try { await storage.change(key, row => ({ ...row, message: "must roll back" })) } catch { abortRejected = true }
      finally { IDBObjectStore.prototype.put = originalPut }
      const afterAbort = await outbox.read(key)
      let updaterRejected = false
      try { await storage.change(key, () => { throw Error("updater failure") }) } catch { updaterRejected = true }
      const extra = (id, authorityKey = "owner-A") => ({ ...before, identity: { ...before.identity, intentId: id, authorityKey } })
      for (const id of ["i-2", "i-3"]) await outbox.enqueue(extra(id))
      await outbox.enqueue(extra("foreign", "owner-B"))
      const first = await outbox.page(before.namespace, null, 2), second = await outbox.page(before.namespace, first.next, 2)
      let invalidLimit = false
      try { await outbox.page(before.namespace, null, 0) } catch { invalidLimit = true }
      await storage.close()
      let closedRejected = false
      try { await storage.read(key) } catch { closedRejected = true }
      return { before, kind: result.kind, sends, lookups, abortRejected, updaterRejected, afterAbort,
        ids: [...first.records, ...second.records].map(row => row.identity.intentId), firstNext: first.next, secondNext: second.next, invalidLimit, closedRejected }
    }, serverReceipt)
    assert.equal(recovered.before.phase, "unknown")
    assert.equal(recovered.kind, "accepted")
    assert.equal(recovered.sends, 0)
    assert.equal(recovered.lookups, 1)
    assert.equal(recovered.abortRejected, true, "request success is not transaction durability")
    assert.equal(recovered.updaterRejected, true)
    assert.equal(recovered.afterAbort.message, "exact ș🙂")
    assert.equal(recovered.afterAbort.phase, "accepted")
    assert.deepEqual(recovered.ids, ["i-1", "i-2", "i-3"])
    assert.ok(recovered.firstNext)
    assert.equal(recovered.secondNext, null)
    assert.equal(recovered.invalidLimit, true)
    assert.equal(recovered.closedRejected, true)
  } finally { await browser.close() }
})
