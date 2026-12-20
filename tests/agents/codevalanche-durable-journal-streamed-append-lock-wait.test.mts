import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * A STREAMED APPEND WAITS FOR THE JOURNAL'S APPEND LOCK OFF THE EVENT LOOP
 * (13 Oct 2026).
 *
 * Another process -- the journal worker opening or compacting the journal --
 * holds `events.append.lock`. A run's output events (`tool.stdout`,
 * `tool.stderr`, and now the harness frames journaled as `evidence.added`) are
 * queued and their queue asks for the lock from a timer: the emitter returns at
 * once and the event loop keeps turning; the events become durable, in call
 * order, with contiguous seqs and a clean audit chain, once the lock is free.
 *  - A synchronous append behind a waiting head takes the lock the synchronous
 *    way (its own bounded wait), after the head: call order holds.
 *  - Past its patience the head fails as a timed-out synchronous take does: the
 *    run's later queued events go with it and its next writer call gets the
 *    held error; nothing reaches the journal out of order.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  verifyCodevalancheAgentDurableEventLogAudit,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  createCodevalancheAgentRunOwner,
  type CodevalancheAgentEventStore,
  type CodevalancheAgentProviderExecutor,
  type CodevalancheAgentRunOwnerStreamEmitter,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

const AT = "2026-10-13T13:48:00.000Z"
const RUNTIME = { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "11111111-1111-4111-8111-111111111111" } as const

function tempJournal(t: TestContext, label: string): string {
  const base = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, `streamed-lock-wait-${label}-`))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return path.join(base, "journal")
}

/** Another process holding `events.append.lock` for `holdMs` (tests/fixtures/codevalanche-journal-append-lock-holder.mts). */
async function holdAppendLock(t: TestContext, rootDir: string, holdMs: number): Promise<{ released: Promise<number> }> {
  const child = spawn(process.execPath, [
    path.resolve("tests/fixtures/codevalanche-journal-append-lock-holder.mts"), path.join(rootDir, "events.append.lock"), String(holdMs),
  ], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  let stdout = ""
  let stderr = ""
  let markReleased: (at: number) => void = () => {}
  const released = new Promise<number>((resolve) => { markReleased = resolve })
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      if (stdout.includes("held\n")) resolve()
      if (stdout.includes("released\n")) markReleased(performance.now())
    })
    child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8") })
    child.on("exit", (code) => { if (code !== 0) reject(new Error(`append lock holder failed: ${code} ${stderr}`)) })
  })
  return { released }
}

/** The longest stretch the event loop went without running a 5 ms timer. */
function watchEventLoop(): { stop(): number } {
  let last = performance.now()
  let longest = 0
  const timer = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 5)
  return { stop() { clearInterval(timer); return Math.max(longest, performance.now() - last) } }
}

async function runStreamingTurn(store: CodevalancheAgentEventStore, stream: (emit: CodevalancheAgentRunOwnerStreamEmitter) => Promise<void>) {
  const provider: CodevalancheAgentProviderExecutor = {
    id: "stream",
    transport: "in_process",
    async execute() { return { ok: true, output: { content: "unused" } } },
    async executeStreaming(_request, emit) {
      emit.started()
      await stream(emit)
      return { ok: true, output: { content: "done" } }
    },
  }
  let next = 0
  const owner = createCodevalancheAgentRunOwner({
    store, now: () => AT, newId: (prefix) => `${prefix}_${(next += 1)}`, runtimeIdentity: RUNTIME, providers: { stream: provider },
  })
  owner.startRun({
    runId: "run_1",
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  })
  owner.requestTool({ capabilityId: "fs.read_file", providerId: "stream", toolCallId: "tool_stream_1",
    toolInput: { relativePath: "README.md", timeoutMs: 60_000 }, cancelPolicy: "boundary_only" })
  await owner.runNextActions()
}

function assertJournalClean(rootDir: string): ReturnType<typeof readCodevalancheAgentDurableEvents>["events"] {
  const events = readCodevalancheAgentDurableEvents(rootDir).events.filter((event) => event.runId === "run_1")
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1), "contiguous seqs")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state, "clean")
  return events
}

const frame = (index: number) => ({ kind: "stream_json" as const, content: JSON.stringify({ type: "assistant", index }) })
const outputOf = (events: ReturnType<typeof assertJournalClean>) => events
  .filter((event) => event.kind === "evidence.added" || event.kind === "tool.stdout")
  .map((event) => event.kind === "evidence.added"
    ? `evidence:${(JSON.parse((event.payload as { content: string }).content) as { index: number }).index}`
    : `stdout:${(event.payload as { chunk: string }).chunk}`)

test("output events wait for another process's append lock off the loop: the emitter returns at once and they land in call order once it is free", async (t) => {
  const rootDir = tempJournal(t, "wait")
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: AT, leaseOwnerId: "owner-wait" })
  let emitMs = 0
  let settledAt = 0
  let releasedAt: Promise<number> | null = null
  let longestLoopStallMs = 0
  await runStreamingTurn(store as CodevalancheAgentEventStore, async (emit) => {
    const holder = await holdAppendLock(t, rootDir, 800)
    releasedAt = holder.released
    const loop = watchEventLoop()
    const started = performance.now()
    emit.evidence(frame(1))
    emit.stdout("a")
    emit.evidence(frame(2))
    emit.stdout("b")
    emit.evidence(frame(3))
    emitMs = performance.now() - started
    await emit.settleOutput!()
    settledAt = performance.now()
    longestLoopStallMs = loop.stop()
  })
  const released = await releasedAt!
  assert.ok(emitMs < 100, `five output events emitted in ${Math.round(emitMs)} ms while the lock was held`)
  assert.ok(longestLoopStallMs < 250, `the event loop kept turning (longest stall ${Math.round(longestLoopStallMs)} ms)`)
  assert.ok(settledAt >= released - 50, "the output became durable only after the holder released the lock")
  const events = assertJournalClean(rootDir)
  assert.deepEqual(outputOf(events), ["evidence:1", "stdout:a", "evidence:2", "stdout:b", "evidence:3"])
  assert.ok(events.some((event) => event.kind === "tool.resolved"))
})

test("a synchronous append behind a head waiting for the lock takes it the synchronous way, after the head: call order holds", async (t) => {
  const rootDir = tempJournal(t, "sync-behind")
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: AT, leaseOwnerId: "owner-sync-behind" })
  await runStreamingTurn(store as CodevalancheAgentEventStore, async (emit) => {
    await holdAppendLock(t, rootDir, 400)
    emit.evidence(frame(1))
    emit.stdout("a")
    // Let the queue's timer find the lock held at least once.
    await new Promise((resolve) => setTimeout(resolve, 60))
    emit.exited(0)
  })
  const events = assertJournalClean(rootDir)
  const kinds = events.map((event) => event.kind)
  assert.ok(kinds.indexOf("evidence.added") < kinds.indexOf("tool.exited"), kinds.join(","))
  assert.deepEqual(outputOf(events), ["evidence:1", "stdout:a"])
})

test("past its patience the head fails as a timed-out synchronous take: the run's later events go with it and its next writer call gets the held error", async (t) => {
  const rootDir = tempJournal(t, "patience")
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: AT, leaseOwnerId: "owner-patience", streamedAppendLockPatienceMs: 300 })
  let thrown: unknown = null
  let releasedAt: Promise<number> | null = null
  await runStreamingTurn(store as CodevalancheAgentEventStore, async (emit) => {
    const holder = await holdAppendLock(t, rootDir, 1_200)
    releasedAt = holder.released
    emit.evidence(frame(1))
    emit.evidence(frame(2))
    await emit.settleOutput!()
    try {
      emit.stdout("after")
    } catch (error) {
      thrown = error
    }
    // The run goes on once the holder is gone; the failure was reported once.
    await releasedAt
    emit.evidence(frame(3))
  }).catch(() => undefined)
  await releasedAt
  assert.match(String((thrown as Error | null)?.message), /^codevalanche_agent_event_log_append_lock_held:/u)
  const events = assertJournalClean(rootDir)
  assert.deepEqual(outputOf(events), ["evidence:3"], "the timed-out head and the run's chunks queued behind it were never written")
})
