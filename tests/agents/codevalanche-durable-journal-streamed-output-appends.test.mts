/**
 * Streamed output appends (lane qv-perf, 10 Oct 2026).
 *
 * A running agent turn stalled the sidecar: every output chunk was a full
 * durable append on the only thread -- ~19 ms, six fsyncs of it ~8 ms -- and a
 * pipe read carrying 25 lines was handled in one callback, so a route waited
 * ~490 ms behind it. Output chunks now run the SAME append steps with each
 * fsync on the thread pool. What these cases pin:
 *  - the stall itself (red before): a route started before a 25-line burst
 *    finishes before the burst is durable, and the burst performs no fsync on
 *    the event loop;
 *  - the durable write sequence of a streamed chunk is the synchronous one,
 *    step for step;
 *  - nothing is acknowledged early: no reader sees a chunk before its head and
 *    anchor are committed; only its writer numbers the run with it;
 *  - order: a synchronous append, another store and the whole-journal reader of
 *    this process all finish the queued chunks first -- in call order, and
 *    without waiting out the append lock the suspended chunk holds;
 *  - a failed fsync rolls the chunk back exactly as before, drops the run's
 *    later chunks and reaches the run's next writer call;
 *  - a process killed while any of a chunk's fsyncs is on the pool recovers
 *    to the committed journal, as the synchronous crash points do.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  resolveCodevalancheAgentDurableEventLogPaths,
  verifyCodevalancheAgentDurableEventLogAudit,
  type CodevalancheAgentDurableEventLogPaths,
  type CodevalancheAgentDurableEventStore,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { readCodevalancheRunLease } from "../../lib/agent/codevalancheAgentRunLease.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  type CodevalancheAgentEventStore,
  type CodevalancheAgentProviderExecutor,
  type CodevalancheAgentRunOwner,
  type CodevalancheAgentRunOwnerStreamEmitter,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

const AT = "2026-10-10T09:00:00.000Z"
const RUN = "run_streamed"
const TOOL = { toolCallId: "tool_stream_1", capabilityId: "fs.read_file", providerId: "local-fs" }

function tempJournal(t: TestContext, label: string): { base: string; rootDir: string; paths: CodevalancheAgentDurableEventLogPaths } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-streamed-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const rootDir = path.join(base, "journal")
  return { base, rootDir, paths: resolveCodevalancheAgentDurableEventLogPaths(rootDir) }
}

function openStore(rootDir: string, ownerId: string): CodevalancheAgentDurableEventStore {
  return createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: AT, leaseOwnerId: ownerId })
}

function prefixEvents(runId = RUN): CodevalancheAgentEvent[] {
  return [
    {
      v: 1, runId, seq: 1, ts: AT, kind: "run.started", payloadV: 1,
      payload: {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_streamed", rootRef: "local:C:/repo" },
        permissionSnapshot: [],
      },
    },
    {
      v: 1, runId, seq: 2, ts: AT, kind: "tool.requested", payloadV: 1,
      payload: { ...TOOL, input: { relativePath: "README.md" }, cancelPolicy: "boundary_only" },
    },
    { v: 1, runId, seq: 3, ts: AT, kind: "tool.started", payloadV: 1, payload: { ...TOOL } },
  ]
}

function chunk(seq: number, runId = RUN): CodevalancheAgentEvent {
  return { v: 1, runId, seq, ts: AT, kind: "tool.stdout", payloadV: 1, payload: { ...TOOL, chunk: `line ${seq}\n` } }
}

/** The committed event count: the anchor is the last file an append publishes. */
function committedCount(paths: CodevalancheAgentDurableEventLogPaths): number {
  return (JSON.parse(fs.readFileSync(paths.anchorPath, "utf8")) as { eventCount: number }).eventCount
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Holds every thread-pool fsync until the test lets it run. */
function holdPoolFsyncs(t: TestContext) {
  const original = fs.fsync.bind(fs)
  const waiting: Array<() => void> = []
  let nextFsync = Promise.withResolvers<void>()
  t.mock.method(fs, "fsync", (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
    waiting.push(() => original(fd, callback))
    nextFsync.resolve()
    nextFsync = Promise.withResolvers<void>()
  })
  return {
    waitForFsync: () => waiting.length > 0 ? Promise.resolve() : nextFsync.promise,
    releaseOne: () => waiting.shift()?.(),
    releaseAll: () => { for (const run of waiting.splice(0)) run() },
  }
}

async function releaseFsyncsUntil(settlement: Promise<void>, hold: ReturnType<typeof holdPoolFsyncs>) {
  const settled = settlement.then(() => "settled" as const)
  while (await Promise.race([settled, hold.waitForFsync().then(() => "fsync" as const)]) === "fsync") {
    hold.releaseOne()
  }
}

function journalTemporaries(paths: CodevalancheAgentDurableEventLogPaths): string[] {
  const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : [])
  return [...list(paths.rootDir), ...list(path.join(paths.rootDir, "leases")), ...list(path.dirname(paths.anchorPath))]
    .filter((name) => name.endsWith(".tmp"))
}

test("a 25-line burst of a running turn no longer holds a route behind it: the route finishes first, with no fsync on the loop", async (t) => {
  const { rootDir, paths } = tempJournal(t, "burst")
  const store = openStore(rootDir, "owner-burst")
  const fsyncSync = fs.fsyncSync.bind(fs)
  let loopFsyncs = 0
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    loopFsyncs += 1
    return fsyncSync(fd)
  })
  const BURST = 25
  let burstFsyncsOnTheLoop = -1
  let durableWhenRouteFinished = -1
  const owner = createStreamingOwner(store, async (emit) => {
    emit.started()
    const before = committedCount(paths)
    // A route: a handful of turns of the loop (awaited reads, a response).
    const route = (async () => {
      for (let index = 0; index < 8; index += 1) await turn()
      durableWhenRouteFinished = committedCount(paths) - before
    })()
    // One pipe read carrying 25 lines, handled in one callback.
    await new Promise<void>((resolve) => setImmediate(() => {
      const loopFsyncsBefore = loopFsyncs
      for (let index = 0; index < BURST; index += 1) emit.stdout(`{"text":"token ${index}"}\n`)
      burstFsyncsOnTheLoop = loopFsyncs - loopFsyncsBefore
      resolve()
    }))
    await route
  })
  startStreamingRun(owner)
  await owner.runNextActions()

  assert.equal(burstFsyncsOnTheLoop, 0, "the burst's fsyncs ran on the thread pool, not on the event loop")
  assert.ok(durableWhenRouteFinished < BURST,
    `the route finished while ${durableWhenRouteFinished} of the ${BURST} chunks were durable (it waited for all of them before)`)
  // ...and the journal holds the whole burst, in order, with the run's end after it.
  const events = readCodevalancheAgentDurableEvents(rootDir).events.filter((event) => event.runId === "run_1")
  const chunks = events.filter((event) => event.kind === "tool.stdout")
  assert.deepEqual(chunks.map((event) => (event.payload as { chunk: string }).chunk),
    Array.from({ length: BURST }, (_, index) => `{"text":"token ${index}"}\n`))
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1))
  const lastChunk = events.indexOf(chunks.at(-1)!)
  assert.ok(events.slice(lastChunk + 1).some((event) => event.kind === "tool.resolved"), "the tool's end follows its output")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
})

test("a streamed chunk is the synchronous append, step for step: journal, lease, events, audit, head, anchor, then the journal is cleared", async (t) => {
  const { rootDir, paths } = tempJournal(t, "sequence")
  const store = openStore(rootDir, "owner-sequence")
  for (const event of prefixEvents()) store.append(event)

  const label = (target: string): string | null => {
    const name = path.basename(target)
    const temporary = name.endsWith(".tmp")
    const tag = (kind: string) => (temporary ? `${kind}.tmp` : kind)
    if (name.endsWith(".lock") || name.includes(".lock.")) return null
    if (path.resolve(target).toLowerCase() === path.resolve(paths.eventsPath).toLowerCase()) return "events"
    if (path.resolve(target).toLowerCase() === path.resolve(paths.auditPath).toLowerCase()) return "audit"
    if (name.startsWith(path.basename(paths.transactionPath))) return tag("journal")
    if (name.startsWith(path.basename(paths.anchorPath))) return tag("anchor")
    if (name.startsWith(path.basename(paths.headPath))) return tag("head")
    if (name.includes(".lease.json")) return tag("lease")
    return null
  }
  const descriptors = new Map<number, string>()
  const sequence: string[] = []
  const openSync = fs.openSync.bind(fs)
  const renameSync = fs.renameSync.bind(fs)
  const rmSync = fs.rmSync.bind(fs)
  const fsyncSync = fs.fsyncSync.bind(fs)
  const fsync = fs.fsync.bind(fs)
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = openSync(...args)
    if (typeof args[0] === "string") descriptors.set(fd, args[0])
    return fd
  })
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const kind = descriptors.has(fd) ? label(descriptors.get(fd)!) : null
    if (kind) sequence.push(`fsync on the loop ${kind}`)
    return fsyncSync(fd)
  })
  t.mock.method(fs, "fsync", (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
    const kind = descriptors.has(fd) ? label(descriptors.get(fd)!) : null
    if (kind) sequence.push(`fsync ${kind}`)
    return fsync(fd, callback)
  })
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    const kind = label(String(args[1]))
    if (kind) sequence.push(`rename ${kind}`)
    return renameSync(...args)
  })
  t.mock.method(fs, "rmSync", (...args: Parameters<typeof fs.rmSync>) => {
    if (path.resolve(String(args[0])).toLowerCase() === path.resolve(paths.transactionPath).toLowerCase()) sequence.push("rm journal")
    return rmSync(...args)
  })

  store.appendStreamed!(chunk(4))
  await store.settleStreamedAppends!()
  t.mock.restoreAll()

  assert.deepEqual(sequence, [
    "fsync journal.tmp",
    "rename journal",
    "fsync lease.tmp",
    "rename lease",
    "fsync events",
    "fsync audit",
    "fsync head.tmp",
    "rename head",
    "fsync anchor.tmp",
    "rename anchor",
    "rm journal",
  ])
  assert.equal(committedCount(paths), 4)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  assert.deepEqual(journalTemporaries(paths), [])
})

test("no reader sees a chunk before its head and anchor are committed; its writer numbers the run with it", { timeout: 10000 }, async (t) => {
  const { rootDir, paths } = tempJournal(t, "ack")
  const store = openStore(rootDir, "owner-ack")
  for (const event of prefixEvents()) store.append(event)
  const hold = holdPoolFsyncs(t)

  store.appendStreamed!(chunk(4))
  await hold.waitForFsync()
  // Suspended mid-append, holding the append lock: readers answer from the committed state.
  assert.deepEqual(store.listImmutable!(RUN).map((event) => event.seq), [1, 2, 3])
  assert.deepEqual(store.list(RUN).map((event) => event.seq), [1, 2, 3])
  assert.deepEqual(store.listSince!(RUN, 0).map((event) => event.seq), [1, 2, 3])
  assert.equal(committedCount(paths), 3)
  // The writer's own view carries it, so its next chunk is numbered after it.
  assert.deepEqual(store.listForWriter!(RUN).map((event) => event.seq), [1, 2, 3, 4])
  store.appendStreamed!(chunk(5))
  assert.deepEqual(store.listForWriter!(RUN).map((event) => event.seq), [1, 2, 3, 4, 5])

  // Each fsync released lets the append take its next step; only the last commits it.
  for (let step = 1; step < 6; step += 1) {
    hold.releaseOne()
    await hold.waitForFsync()
    assert.equal(committedCount(paths), 3, `still uncommitted after fsync ${step} of 6`)
    assert.equal(store.listImmutable!(RUN).length, 3)
  }
  await releaseFsyncsUntil(store.settleStreamedAppends!(), hold)
  assert.deepEqual(store.listImmutable!(RUN).map((event) => event.seq), [1, 2, 3, 4, 5])
  assert.equal(committedCount(paths), 5)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
})

test("a synchronous append first writes every queued chunk, in call order", { timeout: 10000 }, async (t) => {
  const { rootDir, paths } = tempJournal(t, "order")
  const store = openStore(rootDir, "owner-order")
  for (const event of prefixEvents()) store.append(event)
  const hold = holdPoolFsyncs(t)

  for (let seq = 4; seq <= 8; seq += 1) store.appendStreamed!(chunk(seq))
  await hold.waitForFsync()
  const exited: CodevalancheAgentEvent = {
    v: 1, runId: RUN, seq: 9, ts: AT, kind: "tool.exited", payloadV: 1, payload: { ...TOOL, exitCode: 0 },
  }
  store.append(exited)

  assert.deepEqual(store.listImmutable!(RUN).map((event) => `${event.seq}:${event.kind}`), [
    "1:run.started", "2:tool.requested", "3:tool.started",
    "4:tool.stdout", "5:tool.stdout", "6:tool.stdout", "7:tool.stdout", "8:tool.stdout",
    "9:tool.exited",
  ])
  assert.equal(committedCount(paths), 9)
  await store.settleStreamedAppends!()
  hold.releaseAll() // the pool's late answer for the chunk finished on the loop is ignored
  await turn()
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  assert.deepEqual(journalTemporaries(paths), [])
})

// Probe b6 on 3fa15d583 (10 Oct 2026): a chunk taken over while its anchor's
// fsync was on the pool kept that handle open; Windows refuses to replace a
// file that is still open (EPERM), so the very next append could neither
// publish its anchor nor roll it back, and the poisoned journal never wrote
// the run's end. Every one of the six fsyncs is a take-over point.
for (const step of [1, 2, 3, 4, 5, 6]) {
  test(`a synchronous append that takes a chunk over at its fsync ${step} of 6 can still replace the files that chunk published`, async (t) => {
    const { rootDir, paths } = tempJournal(t, `takeover-${step}`)
    const store = openStore(rootDir, "owner-takeover")
    for (const event of prefixEvents()) store.append(event)
    const hold = holdPoolFsyncs(t)

    store.appendStreamed!(chunk(4))
    await hold.waitForFsync()
    for (let reached = 1; reached < step; reached += 1) {
      hold.releaseOne()
      await hold.waitForFsync()
    }
    store.append(chunk(5))
    store.append({ v: 1, runId: RUN, seq: 6, ts: AT, kind: "tool.exited", payloadV: 1, payload: { ...TOOL, exitCode: 0 } })

    assert.deepEqual(store.listImmutable!(RUN).map((event) => event.seq), [1, 2, 3, 4, 5, 6])
    assert.equal(committedCount(paths), 6)
    assert.equal(fs.existsSync(paths.transactionPath), false)
    hold.releaseAll() // the pool's late answer for the handle finished on the loop is ignored
    await turn()
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
    assert.deepEqual(journalTemporaries(paths), [])
  })
}

test("another store and the whole-journal reader of this process finish the queued chunks instead of waiting out the append lock", { timeout: 10000 }, async (t) => {
  const { rootDir } = tempJournal(t, "other-store")
  const store = openStore(rootDir, "owner-writer")
  for (const event of prefixEvents()) store.append(event)
  const hold = holdPoolFsyncs(t)
  for (let seq = 4; seq <= 6; seq += 1) store.appendStreamed!(chunk(seq))
  await hold.waitForFsync()

  const startedAt = Date.now()
  const other = openStore(rootDir, "owner-other")
  assert.deepEqual(other.list(RUN).map((event) => event.seq), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir, RUN).events.map((event) => event.seq), [1, 2, 3, 4, 5, 6])
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1_500, `the other store waited ${elapsed} ms (the append lock times out at 2 s)`)
  hold.releaseAll()
  await turn()
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
})

test("a chunk whose fsync fails is rolled back as before, the run's later chunks go with it, and the run's next writer call gets the error", async (t) => {
  const { rootDir, paths } = tempJournal(t, "failure")
  const store = openStore(rootDir, "owner-failure")
  for (const event of prefixEvents()) store.append(event)
  const fsync = fs.fsync.bind(fs)
  let poolFsyncs = 0
  t.mock.method(fs, "fsync", (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
    poolFsyncs += 1
    // The third fsync of the first chunk is its events append.
    if (poolFsyncs === 3) {
      setImmediate(() => callback(Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO", syscall: "fsync" })))
      return
    }
    fsync(fd, callback)
  })
  const leaseBefore = readCodevalancheRunLease(rootDir, RUN)

  for (let seq = 4; seq <= 6; seq += 1) store.appendStreamed!(chunk(seq))
  await store.settleStreamedAppends!()

  assert.equal(committedCount(paths), 3, "nothing of the failed chunk, nor of the chunks after it, was committed")
  assert.deepEqual(store.listForWriter!(RUN).map((event) => event.seq), [1, 2, 3])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  assert.equal(fs.existsSync(paths.transactionPath), false)
  assert.deepEqual(journalTemporaries(paths), [])
  assert.deepEqual(readCodevalancheRunLease(rootDir, RUN), leaseBefore, "the lease is restored exactly")
  assert.throws(() => store.appendStreamed!(chunk(4)), /EIO/, "the run's next writer call gets the error")
  store.appendStreamed!(chunk(4))
  await store.settleStreamedAppends!()
  assert.deepEqual(store.listImmutable!(RUN).map((event) => event.seq), [1, 2, 3, 4])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
})

// N24 (13 Oct 2026): the run's end used to write a burst's whole backlog ON the
// event loop. The scenario's shape (140 lines and one large chunk in ~28 ms, then
// the turn's result) made `tool.resolved` drain all 142 chunks: 858 fsyncSync and
// ~2.9 s of a stopped sidecar on C:, 218 s on the slow D: disk.
function exitedEvent(runId: string, seq: number): CodevalancheAgentEvent {
  return { v: 1, runId, seq, ts: AT, kind: "tool.exited", payloadV: 1, payload: { ...TOOL, exitCode: 0 } }
}

function countLoopFsyncs(t: TestContext): () => number {
  const fsyncSync = fs.fsyncSync.bind(fs)
  let count = 0
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    count += 1
    return fsyncSync(fd)
  })
  return () => count
}

for (const outcome of ["returns", "throws"] as const) {
  test(`N24: a turn that streamed a burst and ${outcome} has its output made durable off the loop; the run's next append writes no backlog there`, async (t) => {
    const { rootDir } = tempJournal(t, `n24-end-${outcome}`)
    const store = openStore(rootDir, "owner-n24-end")
    const loopFsyncs = countLoopFsyncs(t)
    const BURST = 40
    let afterBurst = -1
    let loopTurnsWhileSettling = 0
    let ticking: ReturnType<typeof setInterval> | undefined
    t.after(() => clearInterval(ticking))
    const owner = createStreamingOwner(store, async (emit) => {
      emit.started()
      for (let index = 0; index < BURST; index += 1) emit.stdout(`burst line ${index}\n`)
      afterBurst = loopFsyncs()
      ticking = setInterval(() => { loopTurnsWhileSettling += 1 }, 1)
      void store.settleStreamedAppends!().then(() => clearInterval(ticking))
      if (outcome === "throws") throw new Error("provider_lost_after_burst")
    })
    startStreamingRun(owner)
    await owner.runNextActions()

    const events = readCodevalancheAgentDurableEvents(rootDir).events.filter((event) => event.runId === "run_1")
    const chunks = events.filter((event) => event.kind === "tool.stdout")
    const afterChunks = events.slice(events.indexOf(chunks.at(-1)!) + 1)
    // What follows the turn is synchronous appends of six fsyncs each, and only
    // those. Before N24 the first of them wrote all 40 queued chunks on the loop
    // first (240 fsyncs more); one chunk's worth of slack is allowed here.
    const endFsyncs = loopFsyncs() - afterBurst
    assert.ok(endFsyncs <= 6 * (afterChunks.length + 1),
      `the turn's ${afterChunks.length} closing appends performed ${endFsyncs} fsyncs on the event loop`)
    assert.ok(loopTurnsWhileSettling > 0, "the event loop served timers while the backlog was written")
    assert.deepEqual(chunks.map((event) => (event.payload as { chunk: string }).chunk),
      Array.from({ length: BURST }, (_, index) => `burst line ${index}\n`))
    assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1))
    assert.equal(afterChunks[0]?.kind, outcome === "returns" ? "tool.resolved" : "tool.failed", "the turn's end follows its output")
    if (outcome === "throws") assert.match(JSON.stringify(afterChunks[0]?.payload), /provider_lost_after_burst/)
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  })
}

test("N24: settling waits for the chunks queued before it, not for another run's later ones; the journal keeps call order", { timeout: 10000 }, async (t) => {
  const { rootDir, paths } = tempJournal(t, "n24-two-runs")
  const store = openStore(rootDir, "owner-n24-two")
  const A = "run_n24_a"
  const B = "run_n24_b"
  for (const event of [...prefixEvents(A), ...prefixEvents(B)]) store.append(event)
  const hold = holdPoolFsyncs(t)
  const calls: string[] = []
  const stream = (runId: string, seq: number) => { store.appendStreamed!(chunk(seq, runId)); calls.push(`${runId}:${seq}`) }

  stream(A, 4); stream(B, 4); stream(A, 5); stream(B, 5)
  let idle = false
  const settlement = store.settleQueuedStreamedAppends!()
  void store.settleStreamedAppends!().then(() => { idle = true })
  // Another run keeps streaming while the first one waits.
  stream(B, 6); stream(B, 7)
  await releaseFsyncsUntil(settlement, hold)
  assert.equal(committedCount(paths), 6 + 4, "exactly the four chunks queued before it are committed")
  assert.equal(idle, false, "the whole queue is not empty: waiting for idle would still be waiting")

  // A's end: synchronous; its drain writes only what arrived meanwhile (B's two), in order.
  const loopFsyncs = countLoopFsyncs(t)
  store.append(exitedEvent(A, 6)); calls.push(`${A}:exited`)
  assert.ok(loopFsyncs() <= 18, `A's end performed ${loopFsyncs()} fsyncs on the loop (two chunks and itself at most)`)
  store.append(exitedEvent(B, 8)); calls.push(`${B}:exited`)

  const journal = readCodevalancheAgentDurableEvents(rootDir).events.slice(6)
    .map((event) => `${event.runId}:${event.kind === "tool.exited" ? "exited" : event.seq}`)
  assert.deepEqual(journal, calls, "journal order is call order across both runs")
  assert.deepEqual(store.listImmutable!(A).map((event) => event.seq), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(store.listImmutable!(B).map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  hold.releaseAll() // the pool's late answer for the chunk taken over on the loop is ignored
  await turn()
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  assert.deepEqual(journalTemporaries(paths), [])
})

test("N24: a chunk failing while a writer settles fails its own run exactly as before; the settle resolves and other runs commit", async (t) => {
  const { rootDir, paths } = tempJournal(t, "n24-failure")
  const store = openStore(rootDir, "owner-n24-failure")
  const A = "run_n24_fail_a"
  const B = "run_n24_fail_b"
  for (const event of [...prefixEvents(A), ...prefixEvents(B)]) store.append(event)
  const leaseBefore = readCodevalancheRunLease(rootDir, A)
  const fsync = fs.fsync.bind(fs)
  let poolFsyncs = 0
  t.mock.method(fs, "fsync", (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
    poolFsyncs += 1
    // The third fsync of the first chunk (A's) is its events append.
    if (poolFsyncs === 3) {
      setImmediate(() => callback(Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO", syscall: "fsync" })))
      return
    }
    fsync(fd, callback)
  })

  store.appendStreamed!(chunk(4, A)); store.appendStreamed!(chunk(4, B))
  store.appendStreamed!(chunk(5, A)); store.appendStreamed!(chunk(5, B))
  await store.settleQueuedStreamedAppends!() // resolves; never rejects

  assert.deepEqual(store.listForWriter!(A).map((event) => event.seq), [1, 2, 3], "A's failed chunk and its later chunk are gone")
  assert.deepEqual(store.listImmutable!(B).map((event) => event.seq), [1, 2, 3, 4, 5])
  assert.equal(committedCount(paths), 6 + 2)
  assert.deepEqual(readCodevalancheRunLease(rootDir, A), leaseBefore, "A's lease is restored exactly")
  assert.throws(() => store.append(exitedEvent(A, 4)), /EIO/, "A's next writer call gets the error, once")
  store.append(exitedEvent(A, 4))
  assert.deepEqual(store.listImmutable!(A).map((event) => event.kind).slice(3), ["tool.exited"])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  assert.equal(fs.existsSync(paths.transactionPath), false)
  assert.deepEqual(journalTemporaries(paths), [])
})

test("N24: a clean exit while a writer awaits the queue still writes every queued chunk (the exit drain)", async (t) => {
  const { rootDir } = tempJournal(t, "n24-exit")
  const chunks = [4, 5, 6, 7, 8].map((seq) => chunk(seq))
  const outcome = await spawnStreamedWorker({
    CODEVALANCHE_CRASH_ROOT: rootDir,
    CODEVALANCHE_CRASH_OWNER: "owner-n24-exit",
    CODEVALANCHE_CRASH_MODE: "exit",
    CODEVALANCHE_CRASH_PREFIX: JSON.stringify(prefixEvents()),
    CODEVALANCHE_CRASH_EVENT: JSON.stringify(chunks[0]),
    CODEVALANCHE_CRASH_EVENTS: JSON.stringify(chunks),
  })
  assert.equal(outcome.code, 0, outcome.stderr)
  assert.match(outcome.stdout, /exiting with 1 in flight/)
  assert.doesNotMatch(outcome.stdout, /settled before exit/)
  openStore(rootDir, "owner-after-exit")
  assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir, RUN).events.map((event) => event.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
})

function spawnStreamedWorker(env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      path.resolve("tests/fixtures/codevalanche-agent-durable-streamed-crash-worker.mts"),
    ], { cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => { stdout += String(data) })
    child.stderr.on("data", (data) => { stderr += String(data) })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

test("a process killed while any of a chunk's fsyncs is on the thread pool recovers to the committed journal", async (t) => {
  for (let fsyncIndex = 1; fsyncIndex <= 6; fsyncIndex += 1) {
    const { rootDir, paths } = tempJournal(t, `crash-${fsyncIndex}`)
    const outcome = await spawnStreamedCrash({ rootDir, ownerId: "owner-streamed-crash", fsyncIndex })
    assert.doesNotMatch(outcome.stdout, /completed/, `the worker died at pool fsync ${fsyncIndex}`)

    openStore(rootDir, "owner-after-crash")
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean", `pool fsync ${fsyncIndex}`)
    assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir, RUN).events.map((event) => event.seq), [1, 2, 3],
      `pool fsync ${fsyncIndex}: the chunk was not committed, so it is not there`)
    assert.equal(readCodevalancheRunLease(rootDir, RUN)?.ownerId, "owner-streamed-crash", `pool fsync ${fsyncIndex}`)
    assert.equal(fs.existsSync(paths.transactionPath), false, `pool fsync ${fsyncIndex}`)
  }
})

function spawnStreamedCrash(input: { rootDir: string; ownerId: string; fsyncIndex: number }): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      path.resolve("tests/fixtures/codevalanche-agent-durable-streamed-crash-worker.mts"),
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CODEVALANCHE_CRASH_ROOT: input.rootDir,
        CODEVALANCHE_CRASH_OWNER: input.ownerId,
        CODEVALANCHE_CRASH_POOL_FSYNC: String(input.fsyncIndex),
        CODEVALANCHE_CRASH_PREFIX: JSON.stringify(prefixEvents()),
        CODEVALANCHE_CRASH_EVENT: JSON.stringify(chunk(4)),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => { stdout += String(data) })
    child.stderr.on("data", (data) => { stderr += String(data) })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0 || /Error/u.test(stderr)) reject(new Error(`streamed crash worker did not die: code=${code} stderr=${stderr}`))
      else resolve({ code, stdout })
    })
  })
}

const RUNTIME = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "11111111-1111-4111-8111-111111111111",
} as const

function createStreamingOwner(
  store: CodevalancheAgentEventStore,
  stream: (emit: CodevalancheAgentRunOwnerStreamEmitter) => Promise<void>,
): CodevalancheAgentRunOwner {
  const provider: CodevalancheAgentProviderExecutor = {
    id: "stream",
    transport: "in_process",
    async execute() {
      return { ok: true, output: { content: "unused" } }
    },
    async executeStreaming(_request, emit) {
      await stream(emit)
      return { ok: true, output: { content: "done" } }
    },
  }
  let next = 0
  return createCodevalancheAgentRunOwner({
    store,
    now: () => AT,
    newId: (prefix) => `${prefix}_${(next += 1)}`,
    runtimeIdentity: RUNTIME,
    providers: { stream: provider },
  })
}

function startStreamingRun(owner: CodevalancheAgentRunOwner): void {
  owner.startRun({
    runId: "run_1",
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "stream",
    toolCallId: "tool_stream_1",
    toolInput: { relativePath: "README.md", timeoutMs: 60_000 },
    cancelPolicy: "boundary_only",
  })
}
