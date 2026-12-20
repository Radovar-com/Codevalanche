import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"
import fsp from "node:fs/promises"
import { claimCodevalancheAgentRunWorkerLease, resolveCodevalancheAgentRunWorkerLeasePath } from "../../lib/agent/codevalancheAgentRunWorkerLease.ts"
import { readFileForUpdate, renameWithTransientRetrySync, writeFileAtomicDurableSync, writeFileAtomicDurable } from "../../desktop/bridge/durable-file-io.mjs"

test("directory flushing cannot turn an already published sync write into a failed binding", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r14-directory-sync-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const open = fs.openSync
  mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === root) throw Object.assign(new Error("directory flush unavailable"), { code: "EIO" })
    return open(...args)
  })
  try { assert.doesNotThrow(() => writeFileAtomicDurableSync(target, "NEW")) } finally { mock.restoreAll() }
  assert.equal(fs.readFileSync(target, "utf8"), "NEW")
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("directory flushing cannot turn an already published async write into a failed binding", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r14-directory-async-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const open = fsp.open
  mock.method(fsp, "open", async (...args: Parameters<typeof fsp.open>) => {
    if (args[0] === root) throw Object.assign(new Error("directory flush unavailable"), { code: "EIO" })
    return open(...args)
  })
  try { await writeFileAtomicDurable(target, "NEW") } finally { mock.restoreAll() }
  assert.equal(fs.readFileSync(target, "utf8"), "NEW")
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("read-for-update distinguishes genuine absence from uncertainty", async () => {
  assert.deepEqual(await readFileForUpdate("fixture", async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }) }), { kind: "absent" })
  const failure = Object.assign(new Error("uncertain"), { code: "EACCES" })
  await assert.rejects(readFileForUpdate("fixture", async () => { throw failure }), (error) => error === failure)
})

test("nontransient rename failure is not retried and preserves the original error", () => {
  const failure = Object.assign(new Error("cross-device"), { code: "EXDEV" })
  let attempts = 0
  assert.throws(() => renameWithTransientRetrySync("source", "target", { rename: () => { attempts += 1; throw failure } }), (error) => error === failure)
  assert.equal(attempts, 1)
})

test("persistent contention has a bounded budget and cleans only its own temp", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fix7-durable-budget-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const failure = Object.assign(new Error("busy"), { code: "EPERM" })
  const started = Date.now()
  assert.throws(() => writeFileAtomicDurableSync(target, "NEW", { budgetMs: 50, rename: () => { throw failure } }), (error) => error === failure)
  assert.ok(Date.now() - started < 2000, "bounded retry never waits indefinitely")
  assert.equal(fs.readFileSync(target, "utf8"), "OLD")
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("worker heartbeat contention returns within half its interval and preserves its owned lease", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r14-sync-latency-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = resolveCodevalancheAgentRunWorkerLeasePath(root, "run-heartbeat-budget")
  let tick!: () => void
  mock.method(globalThis, "setInterval", (callback: () => void) => { tick = callback; return { unref() {} } as never })
  const lease = claimCodevalancheAgentRunWorkerLease({ rootDir: root, runId: "run-heartbeat-budget", runtimeIdentity: { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } })
  const before = fs.readFileSync(target)
  const rename = fs.renameSync
  const busy = Object.assign(new Error("synthetic sharing contention"), { code: "EPERM" })
  mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => { if (args[1] === target) throw busy; return rename(...args) })
  try {
    const started = performance.now()
    assert.doesNotThrow(tick)
    assert.ok(performance.now() - started < 250, "best-effort heartbeat cannot stall its entire 500ms interval")
    assert.deepEqual(fs.readFileSync(target), before)
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)])
  } finally { mock.restoreAll(); lease.release() }
})

test("general synchronous state writes retry Windows contention past 100ms and preserve bytes on POSIX refusal", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r14-general-retry-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const before = fs.readFileSync(target)
  const failure = Object.assign(new Error("sharing tail"), { code: "EPERM" })
  let attempts = 0
  const started = performance.now()
  const rename = fs.renameSync
  const write = () => writeFileAtomicDurableSync(target, "COMPLETE-NEW-BYTES", { rename: (...args: Parameters<typeof fs.renameSync>) => {
    attempts += 1
    if (performance.now() - started < 180) throw failure
    return rename(...args)
  } })
  if (process.platform === "win32") {
    write()
    assert.ok(attempts > 1, `contention reached ${attempts} rename attempts`)
    assert.equal(fs.readFileSync(target, "utf8"), "COMPLETE-NEW-BYTES")
  } else {
    assert.throws(write, (error) => error === failure)
    assert.equal(attempts, 1)
    assert.deepEqual(fs.readFileSync(target), before)
  }
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("general persistent sharing contention stops at its default deadline with old bytes and no staging residue", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r14-default-deadline-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const failure = Object.assign(new Error("persistent sharing"), { code: "EPERM" })
  const started = performance.now()
  assert.throws(() => writeFileAtomicDurableSync(target, "NEW", { rename: () => { throw failure } }), (error) => error === failure)
  assert.ok(performance.now() - started < 1000, "the default retry deadline remains bounded")
  assert.equal(fs.readFileSync(target, "utf8"), "OLD")
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("an interrupted close leaves the old target and removes the staged bytes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fix7-durable-close-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  fs.writeFileSync(target, "OLD")
  const actualClose = fs.closeSync
  const failure = Object.assign(new Error("close failed"), { code: "EIO" })
  let failed = false
  mock.method(fs, "closeSync", (fd: number) => { if (!failed) { failed = true; throw failure }; return actualClose(fd) })
  try { assert.throws(() => writeFileAtomicDurableSync(target, "NEW"), (error) => error === failure) } finally { mock.restoreAll() }
  assert.equal(fs.readFileSync(target, "utf8"), "OLD")
  assert.deepEqual(fs.readdirSync(root), ["state.json"])
})

test("a contained writer rechecks publication and only cleans up staging it opened", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "durable-contained-publication-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const target = path.join(root, "state.json")
  const foreign = path.join(root, "foreign.tmp")
  fs.writeFileSync(target, "OLD")
  fs.writeFileSync(foreign, "FOREIGN")
  const refusal = new Error("destination refused at publication")

  for (const write of [writeFileAtomicDurableSync, writeFileAtomicDurable]) {
    await assert.rejects(async () => write(target, "NEW", {
      preparePath: (candidate: string) => {
        if (candidate === target) {
          assert.equal(fs.readFileSync(target, "utf8"), "OLD")
          const temp = fs.readdirSync(root).find((name) => name.startsWith("state.json.tmp."))
          assert.ok(temp, "the destination is checked after staging")
          assert.equal(fs.readFileSync(path.join(root, temp), "utf8"), "NEW")
          throw refusal
        }
        return candidate
      },
    }), (error) => error === refusal)
    assert.deepEqual(fs.readdirSync(root).sort(), ["foreign.tmp", "state.json"])
    await assert.rejects(async () => write(target, "NEW", { preparePath: () => foreign }), { code: "EEXIST" })
    assert.equal(fs.readFileSync(foreign, "utf8"), "FOREIGN")
    assert.equal(fs.readFileSync(target, "utf8"), "OLD")
  }
})
