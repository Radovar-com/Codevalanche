import assert from "node:assert/strict"
import { mkdtemp, open, readFile, rename, mkdir, realpath, rm } from "node:fs/promises"
import path from "node:path"
import test, { after } from "node:test"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import type { SteerClientAckPort, SteerClientDraft, SteerClientRecord, SteerClientStorage } from "../../lib/agent/codevalancheSteerClientOutboxContract.ts"

const engine = await import("../../lib/agent/codevalancheSteerClientOutbox.ts").catch(() => null)
const tails = new Map<string, Promise<unknown>>()
const baseRoot = process.env.L4_STEER_TEST_ROOT ?? tmpdir()
await mkdir(baseRoot, { recursive: true })
const root = await mkdtemp(path.join(baseRoot, "l4-steer-client-"))
after(async () => {
  const resolved = await realpath(root)
  assert.equal(resolved, path.resolve(root))
  assert.equal(path.dirname(resolved), await realpath(baseRoot))
  assert.ok(path.basename(resolved).startsWith("l4-steer-client-"))
  await rm(resolved, { recursive: true })
})

// Real private filesystem persistence, with atomic per-key transactions. No
// product server store, native delivery or user profile participates here.
async function fixture() {
  const directory = await mkdtemp(path.join(root!, "client-"))
  const file = (key: string) => path.join(directory, createHash("sha256").update(key).digest("hex") + ".json")
  const storage: SteerClientStorage = {
    async read(key) {
      try { return JSON.parse(await readFile(file(key), "utf8")) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
    },
    async change(key, update) {
      const tailKey = directory + key
      const previous = tails.get(tailKey) ?? Promise.resolve()
      const next = previous.catch(() => {}).then(async () => {
        const record = update(await storage.read(key))
        const target = file(key), temp = target + ".tmp"
        const handle = await open(temp, "w")
        try { await handle.writeFile(JSON.stringify(record)); await handle.sync() } finally { await handle.close() }
        await rename(temp, target)
        return structuredClone(record)
      })
      tails.set(tailKey, next)
      try { return await next } finally { if (tails.get(tailKey) === next) tails.delete(tailKey) }
    },
    async page() { throw new Error("not used by filesystem engine tests") },
  }
  let sends = 0, lookups = 0, current = true
  let send: SteerClientAckPort["send"] = async record => accepted(record)
  let lookup: SteerClientAckPort["lookup"] = async () => ({ kind: "unknown", reason: "no_server_receipt" })
  const ack: SteerClientAckPort = {
    send: record => { sends++; return send(record) },
    lookup: record => { lookups++; return lookup(record) },
    // The fake transport emits a normalized Sol1 port view, not a real wire
    // receipt. Actual wire parsing/integration is deliberately not claimed.
    inspect: async raw => raw as Awaited<ReturnType<SteerClientAckPort["inspect"]>>,
  }
  const make = (store = storage) => {
    assert.ok(engine, "durable client outbox implementation is missing")
    return engine.createSteerClientOutbox({ storage: store, ack, isCurrent: () => current })
  }
  return { storage, make, counts: () => ({ sends, lookups }),
    send: (value: typeof send) => { send = value }, lookup: (value: typeof lookup) => { lookup = value },
    withdraw: () => { current = false } }
}
function draft(): SteerClientDraft {
  return { identity: { authorityKey: "actor-A", tenantId: "tenant-A", userId: "user-A", workspaceId: "ws", conversationId: "conv", intentId: "intent-1",
    runId: "run-1", turnId: "turn-1", harnessId: "codex", driverId: "lmstudio", accountKey: "connection-A", modelId: "model-A" },
    draftRevision: "revision-1", message: " exact \r\nș🙂 ", bodyIdentity: "Sol1-body-identity-fixture", materials: [],
    attachmentSnapshot: { selected: [{ id: "attachment-A", batchId: "batch-A" }] } }
}
function accepted(record: SteerClientRecord) {
  return { kind: "accepted", identity: record.identity, bodyIdentity: record.bodyIdentity,
    receipt: { serverFixture: true, intentId: record.identity.intentId, bodyIdentity: record.bodyIdentity } } as const
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }

test("captures exact text and attachment selection before await, commits inflight before send", async () => {
  const f = await fixture(), outbox = f.make(), source = structuredClone(draft())
  const pending = outbox.enqueue(source)
  ;(source.attachmentSnapshot as { selected: { id: string }[] }).selected[0]!.id = "later-file"
  const record = await pending
  f.send(async sending => {
    const durable = await f.storage.read(sending.key)
    assert.equal(durable?.phase, "inflight")
    assert.equal(durable?.message, " exact \r\nș🙂 ")
    assert.deepEqual(durable?.attachmentSnapshot, { selected: [{ id: "attachment-A", batchId: "batch-A" }] })
    return accepted(sending)
  })
  assert.equal((await outbox.deliver(record.key)).kind, "accepted")
})

test("failed durable prepare or inflight claim never permits transport", async () => {
  const f = await fixture()
  const broken: SteerClientStorage = { ...f.storage, change: async () => { throw new Error("disk full") } }
  await assert.rejects(f.make(broken).enqueue(draft()), /disk full/)
  const record = await f.make().enqueue(draft())
  await assert.rejects(f.make(broken).deliver(record.key), /disk full/)
  assert.deepEqual(f.counts(), { sends: 0, lookups: 0 })
})

test("concurrent delivery and accepted retries never resend the captured intent", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft()), gate = deferred<unknown>()
  const entered = deferred<void>()
  f.send(async () => { entered.resolve(); return gate.promise })
  const first = outbox.deliver(record.key)
  await entered.promise
  assert.equal((await f.make().deliver(record.key)).kind, "unknown")
  gate.resolve(accepted(record))
  assert.equal((await first).kind, "accepted")
  f.lookup(async r => accepted(r))
  assert.equal((await f.make().deliver(record.key)).kind, "accepted")
  assert.deepEqual(f.counts(), { sends: 1, lookups: 2 })
})

test("lost ACK after server acceptance recovers from disk by lookup without resend", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
  f.send(async () => { throw new Error("response lost after server accepted") })
  assert.equal((await outbox.deliver(record.key)).kind, "unknown")
  assert.equal((await f.storage.read(record.key))?.phase, "unknown")
  f.lookup(async r => accepted(r))
  const recovered = await f.make().reconcile(record.key)
  assert.equal(recovered.kind, "accepted")
  assert.deepEqual(f.counts(), { sends: 1, lookups: 1 })
})

test("unknown across repeated restarts preserves the original intent and never retries delivery", async () => {
  const f = await fixture(), record = await f.make().enqueue(draft())
  f.send(async () => { throw new Error("timeout") })
  await f.make().deliver(record.key)
  for (let n = 0; n < 3; n++) assert.equal((await f.make().deliver(record.key)).kind, "unknown")
  assert.equal((await f.storage.read(record.key))?.identity.intentId, "intent-1")
  assert.deepEqual(f.counts(), { sends: 1, lookups: 3 })
})

test("changed text, files, revision, target or bodyIdentity conflict under the same intent", async () => {
  const f = await fixture(), outbox = f.make(), original = draft()
  await outbox.enqueue(original)
  const variants = [ { ...original, message: "changed" }, { ...original, bodyIdentity: "different" },
    { ...original, draftRevision: "new" }, { ...original, materials: [{ id: "another" }] },
    { ...original, attachmentSnapshot: { selected: ["another"] } },
    { ...original, identity: { ...original.identity, runId: "other-run" } },
    { ...original, identity: { ...original.identity, accountKey: "other-account" } } ]
  for (const variant of variants) await assert.rejects(outbox.enqueue(variant), /intent_conflict/)
  assert.equal((await outbox.enqueue(original)).phase, "prepared")
  assert.equal(f.counts().sends, 0)
})

test("mismatched ACK binding or bodyIdentity cannot publish or consume the draft", async () => {
  for (const field of ["authorityKey", "tenantId", "userId", "runId", "turnId", "intentId", "harnessId", "accountKey", "modelId", "workspaceId", "conversationId", "driverId", "bodyIdentity"]) {
    const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
    f.send(async r => field === "bodyIdentity" ? { ...accepted(r), bodyIdentity: "foreign" }
      : { ...accepted(r), identity: { ...r.identity, [field]: "foreign" } })
    const result = await outbox.deliver(record.key)
    assert.equal(result.kind, "unknown", field)
    assert.equal(outbox.canAdopt(result, draft()), false)
    assert.equal((await f.storage.read(record.key))?.phase, "unknown")
  }
})

test("local receipt write failure retains known server acceptance and repairs on lookup", async () => {
  const f = await fixture()
  const failing: SteerClientStorage = { ...f.storage, change: (key, update) => f.storage.change(key, current => {
    const next = update(current); if (next.phase === "accepted") throw new Error("local ACK write failed"); return next
  }) }
  const outbox = f.make(failing), record = await outbox.enqueue(draft()), result = await outbox.deliver(record.key)
  assert.equal(result.kind, "accepted")
  if (result.kind === "accepted") assert.equal(result.localReceipt, "pending")
  assert.equal((await f.storage.read(record.key))?.phase, "inflight")
  f.lookup(async r => accepted(r))
  assert.equal((await f.make().reconcile(record.key)).kind, "accepted")
  assert.equal((await f.storage.read(record.key))?.phase, "accepted")
  assert.equal(f.counts().sends, 1)
})

test("late ACK persists for the original owner but cannot clear the current owner or newer draft", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
  f.send(async r => { f.withdraw(); return accepted(r) })
  const result = await outbox.deliver(record.key)
  assert.equal(result.kind, "accepted")
  if (result.kind === "accepted") assert.equal(result.publicationAllowed, false)
  assert.equal(outbox.canAdopt(result, draft()), false)
  assert.equal(await outbox.consume(result, draft()), false)
  assert.equal((await f.storage.read(record.key))?.phase, "accepted")
})

test("adoption requires a live validated result and exact captured ticket; consume is idempotent", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft()), result = await outbox.deliver(record.key)
  assert.equal(outbox.canAdopt(structuredClone(result), draft()), false)
  assert.equal(outbox.canAdopt(result, { ...draft(), draftRevision: "revision-2" }), false)
  assert.equal(outbox.canAdopt(result, { ...draft(), attachmentSnapshot: { selected: ["new file with same text"] } }), false)
  assert.equal(outbox.canAdopt(result, draft()), true)
  assert.equal(await outbox.consume(result, draft()), true)
  assert.equal(await outbox.consume(result, draft()), true)
  assert.equal((await f.storage.read(record.key))?.phase, "consumed")
  f.lookup(async () => ({ kind: "unknown", reason: "unavailable" }))
  const restarted = f.make(), fresh = await restarted.reconcile(record.key)
  assert.equal(fresh.kind, "unknown", "cached accepted UI state is not fresh server authority")
  assert.equal(restarted.canAdopt(result, draft()), false)
  assert.equal(f.counts().sends, 1)
})

test("withdrawal before dispatch preserves the captured draft without contacting transport", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
  f.withdraw()
  assert.equal((await outbox.deliver(record.key)).kind, "withdrawn")
  assert.equal((await f.storage.read(record.key))?.message, draft().message)
  assert.deepEqual(f.counts(), { sends: 0, lookups: 0 })
})

test("proven refusal is terminal and retains text/files for explicit new intent", async () => {
  const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
  f.send(async r => ({ kind: "refused", identity: r.identity, bodyIdentity: r.bodyIdentity, reason: "native_refused" }))
  assert.equal((await outbox.deliver(record.key)).kind, "refused")
  assert.equal((await f.make().deliver(record.key)).kind, "refused")
  assert.equal((await f.storage.read(record.key))?.message, draft().message)
  assert.deepEqual(f.counts(), { sends: 1, lookups: 0 })
})

test("a real process crash after durable claim reopens inflight and only looks up the same intent", async () => {
  const directory = await mkdtemp(path.join(root!, "process-crash-")), file = path.join(directory, "record.json")
  const moduleUrl = pathToFileURL(path.resolve("lib/agent/codevalancheSteerClientOutbox.ts")).href
  const common = `
    import { readFile, open, rename } from 'node:fs/promises';
    import { createSteerClientOutbox } from ${JSON.stringify(moduleUrl)};
    const file = ${JSON.stringify(file)};
    const storage = {
      async read() { try { return JSON.parse(await readFile(file, 'utf8')); } catch(e) { if(e.code==='ENOENT') return null; throw e; } },
      async change(key, update) { const value=update(await this.read()); const h=await open(file+'.tmp','w');
        try { await h.writeFile(JSON.stringify(value)); await h.sync(); } finally { await h.close(); }
        await rename(file+'.tmp',file); return value; },
      async page() { throw Error('not used'); }
    };
    const draft = ${JSON.stringify(draft())};
  `
  const first = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", common + `
    const ack={send:async()=>process.exit(81),lookup:async()=>process.exit(82),inspect:async raw=>raw};
    const outbox=createSteerClientOutbox({storage,ack,isCurrent:()=>true});
    const record=await outbox.enqueue(draft); await outbox.deliver(record.key);
  `], { encoding: "utf8", timeout: 15_000 })
  assert.equal(first.status, 81, first.stderr)
  const crashed = JSON.parse(await readFile(file, "utf8"))
  assert.equal(crashed.phase, "inflight")
  assert.equal(crashed.message, " exact \r\nș🙂 ")
  const second = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", common + `
    let lookups=0;
    const ack={send:async()=>process.exit(82),lookup:async record=>{lookups++;return {kind:'accepted',identity:record.identity,
      bodyIdentity:record.bodyIdentity,receipt:{serverFixture:true}}},inspect:async raw=>raw};
    const outbox=createSteerClientOutbox({storage,ack,isCurrent:()=>true});
    const before=await storage.read(); const result=await outbox.deliver(before.key);
    process.stdout.write(JSON.stringify({kind:result.kind,lookups,intentId:result.record.identity.intentId}));
  `], { encoding: "utf8", timeout: 15_000 })
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(JSON.parse(second.stdout), { kind: "accepted", lookups: 1, intentId: "intent-1" })
})

test("corrupt stored receipt, key or phase cannot turn into a fresh delivery", async () => {
  for (const mutate of [
    (row: SteerClientRecord) => ({ ...row, phase: "invented" }),
    (row: SteerClientRecord) => ({ ...row, key: "foreign-key" }),
    (row: SteerClientRecord) => ({ ...row, phase: "accepted", receipt: null, attemptId: "a" }),
    (row: SteerClientRecord) => ({ ...row, phase: "inflight", attemptId: null }),
    (row: SteerClientRecord) => ({ ...row, phase: "prepared", attemptId: "old-attempt" }),
  ]) {
    const f = await fixture(), outbox = f.make(), record = await outbox.enqueue(draft())
    await f.storage.change(record.key, current => mutate(current!) as SteerClientRecord)
    await assert.rejects(outbox.deliver(record.key), /steer_client_corrupt_record/)
    assert.deepEqual(f.counts(), { sends: 0, lookups: 0 })
  }
})
