import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * Lot G — G2 (REL-01): crash recovery of the durable journal must never read
 * `events.jsonl` whole.
 *
 * A process killed between writing `events.transaction.json` and deleting it
 * (Quit, an update, a crash while an agent streams) leaves the transaction
 * journal behind, and every later open and append runs recovery first. Recovery
 * used to read the whole events file into memory, write a full copy of it as a
 * "probe", and verify that copy through a reader that decodes the file into ONE
 * string. Node 24 cannot build a string longer than 536,870,888 characters, so
 * past that size recovery threw, the log was refused for mutation, and no run
 * could start again until someone deleted a file by hand. The owner's journal
 * was 520,931,086 bytes on 25 Sep 2026.
 *
 * The tests below pin the new contract: recovery verifies the committed prefix
 * by streaming it, with no probe copy and no whole-file read, still refuses a
 * tampered prefix, and still rolls a crash back or forward exactly as before.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  initializeCodevalancheAgentDurableEventLog,
  readCodevalancheAgentDurableEventLogManifest,
  readCodevalancheAgentDurableEvents,
  resolveCodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  buildCodevalancheAgentDurableEventLogHead,
  writeCodevalancheAgentDurableEventLogHeadAtomic,
} from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const OWNER_ID = "owner-g2-recovery"
/** Node 24's `buffer.constants.MAX_STRING_LENGTH`: the reader that decoded the file whole could not go past it. */
const V8_MAX_STRING_LENGTH = 536_870_888

function tempLogRoot(label: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-g2-${label}-`))
}

function runStartedEvent(runId: string, workspaceId: string): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq: 1,
    ts: "2026-06-03T11:00:00.000Z",
    kind: "run.started",
    payloadV: 1,
    payload: {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: workspaceId, rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    },
  }
}

function openStore(rootDir: string) {
  return createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "2026-06-03T11:00:00.000Z",
    leaseOwnerId: OWNER_ID,
    leaseTtlMs: 60_000,
  })
}

/**
 * Grows a freshly initialised, still-empty signed journal past the V8 string
 * limit with whitespace, and re-signs its head and anchor to cover those bytes.
 *
 * Blank lines are part of the committed bytes (`eventsBytes`) but not of the
 * chain: both the streaming walk and the old whole-file reader skip them. So
 * this is a VALID signed journal of the size that broke recovery, built in a
 * second instead of from half a gigabyte of real events.
 */
function padEmptySignedJournalPastStringLimit(rootDir: string): void {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  const manifest = readCodevalancheAgentDurableEventLogManifest(rootDir)
  const block = Buffer.alloc(1024 * 1024, 0x20)
  block[block.length - 1] = 0x0a
  const descriptor = fs.openSync(paths.eventsPath, "a")
  try {
    let written = 0
    while (written <= V8_MAX_STRING_LENGTH) written += fs.writeSync(descriptor, block)
  } finally {
    fs.closeSync(descriptor)
  }
  const head = buildCodevalancheAgentDurableEventLogHead({
    paths,
    manifest,
    eventCount: 0,
    lastMac: null,
    eventsBytes: fs.statSync(paths.eventsPath).size,
    auditBytes: 0,
  })
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.headPath, head)
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.anchorPath, head)
}

function spawnCrashProcess(input: {
  rootDir: string
  crashPoint: string
  event: CodevalancheAgentEvent
}): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--experimental-specifier-resolution=node",
      path.resolve("tests/fixtures/codevalanche-agent-durable-crash-worker.mts"),
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CODEVALANCHE_CRASH_ROOT: input.rootDir,
        CODEVALANCHE_CRASH_OWNER: OWNER_ID,
        CODEVALANCHE_CRASH_POINT: input.crashPoint,
        CODEVALANCHE_CRASH_EVENT: JSON.stringify(input.event),
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += String(chunk) })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 86 && stderr) reject(new Error(`crash worker failed: code=${code} stderr=${stderr}`))
      else resolve(code)
    })
  })
}

/** Records every `fs.readFileSync` of `filePath` made while `run` executes. */
function recordWholeReads<T>(filePath: string, run: () => T): { value: T; wholeReads: number } {
  const resolved = path.resolve(filePath)
  const fsModule = fs as unknown as { readFileSync: typeof fs.readFileSync }
  const original = fsModule.readFileSync
  let wholeReads = 0
  fsModule.readFileSync = ((target: unknown, options: unknown) => {
    if (typeof target === "string" && path.resolve(target) === resolved) wholeReads += 1
    return (original as (a: unknown, b: unknown) => unknown)(target, options)
  }) as typeof fs.readFileSync
  try {
    return { value: run(), wholeReads }
  } finally {
    fsModule.readFileSync = original
  }
}

test("crash recovery verifies the committed prefix without reading events.jsonl whole", async () => {
  for (const crashPoint of ["after_events_sync", "after_anchor"]) {
    const rootDir = tempLogRoot(`no-whole-read-${crashPoint}`)
    try {
      openStore(rootDir).append(runStartedEvent("run_committed", "workspace_committed"))
      assert.equal(await spawnCrashProcess({
        rootDir,
        crashPoint,
        event: runStartedEvent("run_in_flight", "workspace_in_flight"),
      }), 86, crashPoint)
      const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
      assert.equal(fs.existsSync(paths.transactionPath), true, `${crashPoint}: the crash must leave the transaction journal`)

      const { wholeReads } = recordWholeReads(paths.eventsPath, () => openStore(rootDir))

      assert.equal(wholeReads, 0, `${crashPoint}: recovery must stream events.jsonl, never read it whole`)
      assert.equal(fs.existsSync(paths.transactionPath), false, `${crashPoint}: recovery must finish`)
      assert.deepEqual(fs.readdirSync(rootDir).filter((name) => name.endsWith(".recovery")), [],
        `${crashPoint}: no probe copy of the journal may be written`)
      const expected = crashPoint === "after_anchor" ? ["run_committed", "run_in_flight"] : ["run_committed"]
      assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir).events.map((event) => event.runId), expected, crashPoint)
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true })
    }
  }
})

test("crash recovery still refuses a committed prefix that was tampered with", async () => {
  const rootDir = tempLogRoot("tampered-prefix")
  try {
    openStore(rootDir).append(runStartedEvent("run_committed", "workspace_1"))
    assert.equal(await spawnCrashProcess({
      rootDir,
      crashPoint: "after_anchor",
      event: runStartedEvent("run_in_flight", "workspace_2"),
    }), 86)
    const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
    const tampered = fs.readFileSync(paths.eventsPath, "utf8").replace("workspace_1", "workspace_X")
    fs.writeFileSync(paths.eventsPath, tampered, "utf8")
    const eventsBefore = fs.readFileSync(paths.eventsPath)
    const journalBefore = fs.readFileSync(paths.transactionPath)

    assert.throws(() => openStore(rootDir), /codevalanche_agent_event_log_transaction_prefix_invalid:chain-mismatch/)
    assert.deepEqual(fs.readFileSync(paths.transactionPath), journalBefore, "a refused recovery keeps the transaction journal")
    assert.deepEqual(fs.readFileSync(paths.eventsPath), eventsBefore, "a refused recovery must not truncate or rewrite events")
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})

test("a journal larger than the V8 string limit recovers from a crash, both rolled back and rolled forward", async () => {
  const rootDir = tempLogRoot("past-string-limit")
  try {
    initializeCodevalancheAgentDurableEventLog({ rootDir, createdAt: "2026-06-03T11:00:00.000Z" })
    padEmptySignedJournalPastStringLimit(rootDir)
    const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
    openStore(rootDir).append(runStartedEvent("run_big_1", "workspace_big_1"))
    assert.ok(fs.statSync(paths.eventsPath).size > V8_MAX_STRING_LENGTH, "the journal must be past the string limit")

    // Killed after the events line was synced, before the head moved: rolled back.
    const sizeBeforeRollback = fs.statSync(paths.eventsPath).size
    assert.equal(await spawnCrashProcess({
      rootDir,
      crashPoint: "after_events_sync",
      event: runStartedEvent("run_big_2", "workspace_big_2"),
    }), 86)
    assert.equal(fs.existsSync(paths.transactionPath), true)
    openStore(rootDir)
    assert.equal(fs.existsSync(paths.transactionPath), false, "rollback recovery must finish on a journal past the string limit")
    assert.equal(fs.statSync(paths.eventsPath).size, sizeBeforeRollback, "the uncommitted line is truncated away")

    // Killed after the anchor moved, before the journal was deleted: rolled forward.
    assert.equal(await spawnCrashProcess({
      rootDir,
      crashPoint: "after_anchor",
      event: runStartedEvent("run_big_3", "workspace_big_3"),
    }), 86)
    assert.equal(fs.existsSync(paths.transactionPath), true)
    const reopened = openStore(rootDir)
    assert.equal(fs.existsSync(paths.transactionPath), false, "roll-forward recovery must finish on a journal past the string limit")
    assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir).events.map((event) => event.runId), ["run_big_1", "run_big_3"])

    // And the log takes new work again.
    reopened.append(runStartedEvent("run_big_4", "workspace_big_4"))
    assert.deepEqual(reopened.list().map((event) => event.runId), ["run_big_1", "run_big_3", "run_big_4"])
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})
