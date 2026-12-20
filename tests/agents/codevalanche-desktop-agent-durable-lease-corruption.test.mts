import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * Lot G — G2 (REL-08): a run lease is durable when written, and a lease file
 * that cannot be parsed never blocks an append or a crash recovery.
 *
 * The lease writer renamed a temp file over the lease WITHOUT fsyncing it. NTFS
 * journals the rename and the size, not the data, so after a power cut the
 * lease can come back with the right size and only zero bytes. The reader then
 * threw a SyntaxError from JSON.parse: every append of that run failed, and a
 * pending transaction's recovery (which reconciles that run's lease) failed,
 * which refused the whole journal for mutation.
 *
 * Contract pinned here:
 *   - the lease temp file is fsynced before it replaces the lease;
 *   - an unparsable lease carries no ownership claim ("expired, owner unknown"):
 *     readers see no lease, and the next locked mutation moves it aside as
 *     `<lease>.corrupt.<time>.<uuid>` (bytes kept for diagnosis) and continues;
 *   - recovery rewrites the lease the transaction implies instead of throwing.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  resolveCodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  readCodevalancheRunLease,
  resolveCodevalancheRunLeasePath,
} from "../../lib/agent/codevalancheAgentRunLease.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const OWNER_ID = "owner-g2-lease"

function tempLogRoot(label: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-g2-${label}-`))
}

function openStore(rootDir: string) {
  return createJsonlCodevalancheAgentEventStore({
    rootDir,
    createdAt: "2026-06-03T11:00:00.000Z",
    leaseOwnerId: OWNER_ID,
    leaseTtlMs: 60_000,
  })
}

function runStartedEvent(runId: string): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq: 1,
    ts: "2026-06-03T11:00:00.000Z",
    kind: "run.started",
    payloadV: 1,
    payload: {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: `workspace_${runId}`, rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    },
  }
}

function toolRequestedEvent(runId: string): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq: 2,
    ts: "2026-06-03T11:00:01.000Z",
    kind: "tool.requested",
    payloadV: 1,
    payload: {
      toolCallId: `tool_${runId}`,
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      input: { relativePath: "README.md" },
      cancelPolicy: "boundary_only",
    },
  }
}

/** What a power cut leaves when the size reached the disk but the data did not. */
function zeroFill(filePath: string): Buffer {
  const zeros = Buffer.alloc(fs.statSync(filePath).size, 0)
  fs.writeFileSync(filePath, zeros)
  return zeros
}

function quarantinedLeases(leasePath: string): string[] {
  const base = path.basename(leasePath)
  return fs.readdirSync(path.dirname(leasePath)).filter((name) => name.startsWith(`${base}.corrupt.`))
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

test("a run lease is fsynced before it replaces the previous lease", () => {
  const rootDir = tempLogRoot("lease-fsync")
  const leasePath = path.resolve(resolveCodevalancheRunLeasePath(rootDir, "run_sync"))
  const fsModule = fs as unknown as {
    openSync: typeof fs.openSync
    fsyncSync: typeof fs.fsyncSync
    closeSync: typeof fs.closeSync
    renameSync: typeof fs.renameSync
  }
  const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, renameSync: fs.renameSync }
  const fdPaths = new Map<number, string>()
  const synced = new Set<string>()
  const renamesOntoLease: { from: string; synced: boolean }[] = []
  fsModule.openSync = ((filePath: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = original.openSync(filePath, flags, mode)
    fdPaths.set(fd, path.resolve(String(filePath)))
    return fd
  }) as typeof fs.openSync
  fsModule.fsyncSync = ((fd: number) => {
    original.fsyncSync(fd)
    const filePath = fdPaths.get(fd)
    if (filePath) synced.add(filePath)
  }) as typeof fs.fsyncSync
  fsModule.closeSync = ((fd: number) => {
    fdPaths.delete(fd)
    original.closeSync(fd)
  }) as typeof fs.closeSync
  fsModule.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (path.resolve(String(to)) === leasePath) {
      renamesOntoLease.push({ from: String(from), synced: synced.has(path.resolve(String(from))) })
    }
    original.renameSync(from, to)
  }) as typeof fs.renameSync
  try {
    const store = openStore(rootDir)
    store.append(runStartedEvent("run_sync"))
    store.append(toolRequestedEvent("run_sync"))
  } finally {
    fsModule.openSync = original.openSync
    fsModule.fsyncSync = original.fsyncSync
    fsModule.closeSync = original.closeSync
    fsModule.renameSync = original.renameSync
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
  assert.ok(renamesOntoLease.length >= 2, "both appends must write the run lease")
  assert.deepEqual(
    renamesOntoLease.filter((rename) => !rename.synced),
    [],
    "every lease temp file must be fsynced before it replaces the lease",
  )
})

test("a zero-filled lease reads as no lease instead of throwing", () => {
  const rootDir = tempLogRoot("lease-read-zero")
  try {
    openStore(rootDir).append(runStartedEvent("run_read"))
    const leasePath = resolveCodevalancheRunLeasePath(rootDir, "run_read")
    zeroFill(leasePath)
    assert.equal(readCodevalancheRunLease(rootDir, "run_read"), null)
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})

test("an append over a zero-filled lease succeeds and moves the unreadable lease aside", () => {
  const rootDir = tempLogRoot("lease-append-zero")
  try {
    openStore(rootDir).append(runStartedEvent("run_zero"))
    const leasePath = resolveCodevalancheRunLeasePath(rootDir, "run_zero")
    const zeros = zeroFill(leasePath)

    const reopened = openStore(rootDir)
    reopened.append(toolRequestedEvent("run_zero"))

    assert.deepEqual(reopened.list("run_zero").map((event) => event.seq), [1, 2])
    assert.equal(readCodevalancheRunLease(rootDir, "run_zero")?.ownerId, OWNER_ID)
    const quarantined = quarantinedLeases(leasePath)
    assert.equal(quarantined.length, 1, "the unreadable lease is kept aside, not silently deleted")
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(leasePath), quarantined[0] as string)), zeros)
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})

test("crash recovery with a zero-filled lease rolls forward and rewrites the committed lease", async () => {
  const rootDir = tempLogRoot("lease-recovery-forward")
  try {
    openStore(rootDir).append(runStartedEvent("run_forward"))
    assert.equal(await spawnCrashProcess({ rootDir, crashPoint: "after_anchor", event: toolRequestedEvent("run_forward") }), 86)
    const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
    const leasePath = resolveCodevalancheRunLeasePath(rootDir, "run_forward")
    assert.equal(fs.existsSync(paths.transactionPath), true)
    zeroFill(leasePath)

    openStore(rootDir)

    assert.equal(fs.existsSync(paths.transactionPath), false, "recovery must finish")
    assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir).events.map((event) => event.seq), [1, 2])
    assert.equal(readCodevalancheRunLease(rootDir, "run_forward")?.ownerId, OWNER_ID)
    assert.equal(quarantinedLeases(leasePath).length, 1)
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})

test("crash recovery with a zero-filled lease rolls back and restores the previous lease", async () => {
  const rootDir = tempLogRoot("lease-recovery-back")
  try {
    openStore(rootDir).append(runStartedEvent("run_back"))
    const leasePath = resolveCodevalancheRunLeasePath(rootDir, "run_back")
    const leaseBefore = readCodevalancheRunLease(rootDir, "run_back")
    assert.ok(leaseBefore)
    assert.equal(await spawnCrashProcess({ rootDir, crashPoint: "after_events_sync", event: toolRequestedEvent("run_back") }), 86)
    const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
    assert.equal(fs.existsSync(paths.transactionPath), true)
    zeroFill(leasePath)

    openStore(rootDir)

    assert.equal(fs.existsSync(paths.transactionPath), false, "recovery must finish")
    assert.deepEqual(readCodevalancheAgentDurableEvents(rootDir).events.map((event) => event.seq), [1])
    assert.deepEqual(readCodevalancheRunLease(rootDir, "run_back"), leaseBefore)
    assert.equal(quarantinedLeases(leasePath).length, 1)
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true })
  }
})
