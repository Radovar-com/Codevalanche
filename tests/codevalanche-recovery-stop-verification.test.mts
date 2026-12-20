/**
 * "End run" must not say stopped until the process is actually gone.
 *
 * These tests use real OS processes that deliberately ignore SIGTERM, because
 * the failure this guards against is precisely the one a mock cannot reproduce:
 * a signal is delivered, the API call returns, and the code calls that success
 * while the agent keeps writing files.
 *
 * Every path that cannot prove death reports `unknown` or `stop_failed`. There
 * is no branch that reaches `stopped` without an observation.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { readCanonicalProcessStartFingerprint } from "../lib/runtime/processStartIdentity.ts"
import {
  endCodevalancheRunProcesses,
  verifyCodevalancheRunProcessesStopped,
  type CodevalancheRunProcessRef,
} from "../lib/codevalanche/recovery/runStopVerification.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const STUBBORN = path.join(HERE, "fixtures", "codevalanche-recovery-stubborn-process.mjs")

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `codevalanche-recovery-stop-${label}-`))
}

type Stubborn = {
  readonly pid: number
  readonly orphanPid: number
  readonly ref: CodevalancheRunProcessRef
  readonly child: ReturnType<typeof spawn>
  readonly exited: Promise<unknown>
}

async function startStubborn(
  label: string,
  orphan = false,
  partialReady = false,
  invalidReadyPid = false,
  malformedReady = false,
  root = tempRoot(label),
  readyTimeoutMs = 20_000,
  onAnnouncedPids?: (pids: readonly number[]) => void,
  extraModes: readonly string[] = [],
): Promise<Stubborn> {
  const readyFile = path.join(root, "ready")
  const child = spawn(process.execPath, [
    STUBBORN,
    readyFile,
    ...(orphan ? ["--orphan"] : []),
    ...(partialReady ? ["--partial-ready"] : []),
    ...(invalidReadyPid ? ["--invalid-ready-pid"] : []),
    ...(malformedReady ? ["--malformed-ready"] : []),
    ...extraModes,
  ], {
    stdio: ["ignore", "ignore", "pipe"],
  })
  const exited = new Promise((resolve) => child.once("exit", resolve))
  let childClosed = false
  const closed = new Promise((resolve) => child.once("close", (value) => {
    childClosed = true
    resolve(value)
  }))
  const cleanupPids = new Set<number>(typeof child.pid === "number" ? [child.pid] : [])
  let stderrBuffer = ""
  child.stderr?.on("data", (chunk) => {
    stderrBuffer += String(chunk)
    let newline = stderrBuffer.indexOf("\n")
    while (newline >= 0) {
      const line = stderrBuffer.slice(0, newline)
      stderrBuffer = stderrBuffer.slice(newline + 1)
      try {
        const announcement = JSON.parse(line) as { format?: unknown; pids?: unknown }
        if (announcement.format === "codevalanche.recovery.stubborn.children.v1" && Array.isArray(announcement.pids)) {
          const announcedPids = announcement.pids.filter(
            (pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0,
          )
          for (const pid of announcedPids) cleanupPids.add(pid)
          onAnnouncedPids?.(announcedPids)
        }
      } catch {
        // Stderr is not trusted readiness data.
      }
      newline = stderrBuffer.indexOf("\n")
    }
  })
  const recordCleanupInventory = () => {
    const inventoryFile = `${readyFile}.children`
    if (!fs.existsSync(inventoryFile)) return
    if (!fs.statSync(inventoryFile).isFile()) return
    const inventory = JSON.parse(fs.readFileSync(inventoryFile, "utf8")) as { pids?: unknown }
    if (!Array.isArray(inventory.pids)) return
    for (const pid of inventory.pids) {
      if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) cleanupPids.add(pid)
    }
  }
  try {
    const setupDeadline = Date.now() + 20_000
    const expectedCleanupPidCount = orphan ? 2 : 1
    while (cleanupPids.size < expectedCleanupPidCount) {
      recordCleanupInventory()
      if (childClosed) throw new Error("stubborn process exited before publishing cleanup identities")
      if (Date.now() > setupDeadline) throw new Error("stubborn process never published cleanup identities")
      await sleep(20)
    }

    while (!fs.existsSync(readyFile)) {
      recordCleanupInventory()
      if (childClosed) throw new Error("stubborn process exited before ready")
      if (Date.now() > setupDeadline) throw new Error("stubborn process never became ready")
      await sleep(20)
    }

    const invalidReadyDeadline = Date.now() + readyTimeoutMs
    while (true) {
      try {
        const { pid, orphanPid } = JSON.parse(fs.readFileSync(readyFile, "utf8"))
        if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) cleanupPids.add(pid)
        if (typeof orphanPid === "number" && Number.isSafeInteger(orphanPid) && orphanPid > 0) cleanupPids.add(orphanPid)
        const fingerprint = readCanonicalProcessStartFingerprint(pid)
        assert.ok(fingerprint, "the test host must be able to read a process start fingerprint")
        return { pid, orphanPid, ref: { pid, startFingerprint: fingerprint, label }, child, exited }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        if (Date.now() > invalidReadyDeadline) {
          throw new Error("stubborn readiness record stayed malformed")
        }
        await sleep(20)
      }
    }
  } catch (error) {
    try { recordCleanupInventory() } catch { /* malformed inventory cannot widen cleanup */ }
    forceKill(...cleanupPids)
    await closed
    try { recordCleanupInventory() } catch { /* malformed inventory cannot widen cleanup */ }
    forceKill(...cleanupPids)
    await Promise.all([...cleanupPids].map((pid) => waitGone(pid)))
    throw error
  }
}

/** Belt and braces: never leave a stubborn process behind, whatever the test did. */
function forceKill(...pids: number[]): void {
  for (const pid of pids) {
    if (!pid) continue
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }
}

async function waitGone(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await sleep(20)
  }
  throw new Error(`process ${pid} never exited`)
}

// --------------------------------------------------------------------------
// Verification
// --------------------------------------------------------------------------

test("no process inventory cannot verify a stop", () => {
  assert.deepEqual(verifyCodevalancheRunProcessesStopped({ processes: [] }), {
    state: "unknown",
    reason: "process_inventory_empty",
    undetermined: [],
  })
})

test("stubborn readiness tolerates a visible partial record and keeps its child cleanable", async () => {
  const target = await startStubborn("partial-ready", false, true)
  try {
    assert.ok(target.pid > 0)
    assert.equal(target.orphanPid, 0)
  } finally {
    forceKill(target.pid)
    await target.exited
    await waitGone(target.pid)
  }
})

test("orphan identities are published before waiting for orphan readiness", async () => {
  const root = tempRoot("orphan-creation-identities")
  const readyFile = path.join(root, "ready")
  const orphanReadyGate = `${readyFile}.orphan.gate`
  let announcedBeforeOrphanReady = false
  const target = await startStubborn(
    "orphan-creation-identities",
    true,
    false,
    false,
    false,
    root,
    20_000,
    (pids) => {
      announcedBeforeOrphanReady = pids.length === 2 && !fs.existsSync(`${readyFile}.orphan`)
      fs.writeFileSync(orphanReadyGate, "ready", "utf8")
    },
    [`--orphan-ready-gate=${orphanReadyGate}`],
  )
  try {
    assert.equal(announcedBeforeOrphanReady, true)
  } finally {
    forceKill(target.pid, target.orphanPid)
    await target.exited
    await Promise.all([waitGone(target.pid), waitGone(target.orphanPid)])
  }
})

test("orphan setup fingerprint failure reaps both the direct and detached stubborn processes", async () => {
  const root = tempRoot("orphan-setup-failure")
  const readyFile = path.join(root, "ready")
  let pids: number[] = []
  try {
    await assert.rejects(
      startStubborn("orphan-setup-failure", true, false, true, false, root),
      /process start fingerprint/u,
    )
    pids = JSON.parse(fs.readFileSync(`${readyFile}.children`, "utf8")).pids
    assert.equal(pids.length, 2, "fixture must publish both cleanup identities before main readiness is accepted")
    await Promise.all(pids.map((pid) => waitGone(pid, 250)))
  } finally {
    forceKill(...pids)
    await Promise.allSettled(pids.map((pid) => waitGone(pid)))
  }
})

test("orphan malformed readiness reaps both processes before a main record can be accepted", async () => {
  const root = tempRoot("orphan-malformed-ready")
  const readyFile = path.join(root, "ready")
  let pids: number[] = []
  try {
    await assert.rejects(
      startStubborn("orphan-malformed-ready", true, false, false, true, root, 100),
      /stubborn readiness record stayed malformed/u,
    )
    pids = JSON.parse(fs.readFileSync(`${readyFile}.children`, "utf8")).pids
    assert.equal(pids.length, 2, "fixture must publish both cleanup identities before malformed readiness")
    await Promise.all(pids.map((pid) => waitGone(pid, 250)))
  } finally {
    forceKill(...pids)
    await Promise.allSettled(pids.map((pid) => waitGone(pid)))
  }
})

test("orphan inventory-publication failure reaps both processes from creation-time identity", async () => {
  const root = tempRoot("orphan-inventory-publication-failure")
  const readyFile = path.join(root, "ready")
  fs.mkdirSync(`${readyFile}.children`)
  const announcedPids: number[] = []
  try {
    await assert.rejects(
      startStubborn(
        "orphan-inventory-publication-failure",
        true,
        false,
        false,
        false,
        root,
        500,
        (pids) => announcedPids.push(...pids),
      ),
      /stubborn process exited before ready/u,
    )
    assert.equal(announcedPids.length, 2, "fixture must announce direct and detached identities before inventory publication")
    await Promise.all(announcedPids.map((pid) => waitGone(pid, 250)))
  } finally {
    forceKill(...announcedPids)
    await Promise.allSettled(announcedPids.map((pid) => waitGone(pid)))
  }
})

test("an empty or worker-only inventory cannot produce a confirmed End run success", async () => {
  for (const inventoryScope of ["none", "worker_lease_only"] as const) {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [],
      inventoryScope,
      terminate: () => {},
      policy: { gracefulWaitMs: 0, escalationWaitMs: 0, finalWaitMs: 0, pollIntervalMs: 0 },
    })
    assert.equal(outcome.state, "stop_unverified", `${inventoryScope} claimed confirmed stop`)
    if (outcome.state === "stop_unverified") assert.match(outcome.reason, /inventory_scope/u)
  }
})

test("a live process is reported still running, not stopped", async () => {
  const target = await startStubborn("live")
  try {
    const verdict = verifyCodevalancheRunProcessesStopped({ processes: [target.ref] })
    assert.equal(verdict.state, "still_running")
    assert.ok(verdict.state === "still_running")
    assert.deepEqual(verdict.survivors.map((ref) => ref.pid), [target.pid])
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a process that has actually exited verifies as stopped", async () => {
  const target = await startStubborn("exited")
  forceKill(target.pid)
  await target.exited
  await waitGone(target.pid)

  assert.deepEqual(verifyCodevalancheRunProcessesStopped({ processes: [target.ref] }), { state: "stopped" })
})

test("a recycled pid is not mistaken for the process we were tracking", async () => {
  const target = await startStubborn("recycled")
  try {
    // Same pid, a fingerprint from a different process generation. The pid is
    // alive but it is not ours, so our process is gone.
    const stale: CodevalancheRunProcessRef = { ...target.ref, startFingerprint: "0".repeat(64) }
    assert.deepEqual(verifyCodevalancheRunProcessesStopped({ processes: [stale] }), { state: "stopped" })
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a retained pid whose generation changed before signalling is never terminated", async () => {
  const retained: CodevalancheRunProcessRef = {
    pid: 424_244,
    startFingerprint: "a".repeat(64),
    label: "retained-descendant",
  }
  const signals: NodeJS.Signals[] = []
  let fingerprintReads = 0

  const outcome = await endCodevalancheRunProcesses({
    requestCancel: async () => {},
    listProcesses: async () => [retained],
    terminate: (_ref, signal) => signals.push(signal),
    probes: {
      isProcessAlive: () => true,
      readProcessStartFingerprint: () => fingerprintReads++ === 0
        ? retained.startFingerprint
        : "b".repeat(64),
    },
    policy: { gracefulWaitMs: 0, escalationWaitMs: 0, finalWaitMs: 0, pollIntervalMs: 0 },
  })

  assert.equal(outcome.state, "stopped")
  assert.deepEqual(signals, [], "a recycled retained pid must not receive either stop signal")
})

test("a live process we cannot identify is unknown, never stopped", async () => {
  const target = await startStubborn("unidentifiable")
  try {
    const verdict = verifyCodevalancheRunProcessesStopped({
      processes: [target.ref],
      probes: { readProcessStartFingerprint: () => null },
    })
    assert.equal(verdict.state, "unknown")
    assert.ok(verdict.state === "unknown")
    assert.deepEqual(verdict.undetermined.map((ref) => ref.pid), [target.pid])
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a process we recorded without an identity is unknown, never stopped", async () => {
  const target = await startStubborn("no-fingerprint")
  try {
    const verdict = verifyCodevalancheRunProcessesStopped({
      processes: [{ pid: target.pid, startFingerprint: null }],
    })
    assert.equal(verdict.state, "unknown")
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a liveness probe that throws yields unknown, never stopped", () => {
  const verdict = verifyCodevalancheRunProcessesStopped({
    processes: [{ pid: 424242, startFingerprint: "a".repeat(64) }],
    probes: {
      isProcessAlive: () => {
        throw new Error("EPERM reading process table")
      },
    },
  })
  assert.equal(verdict.state, "unknown")
  assert.ok(verdict.state === "unknown")
  assert.match(verdict.reason, /liveness_probe_failed/u)
})

test("one survivor outranks any number of undetermined processes", async () => {
  const target = await startStubborn("survivor-outranks")
  try {
    const verdict = verifyCodevalancheRunProcessesStopped({
      processes: [target.ref, { pid: 424243, startFingerprint: null }],
      probes: {
        isProcessAlive: (pid) => (pid === target.pid ? true : true),
        readProcessStartFingerprint: (pid) => (pid === target.pid ? target.ref.startFingerprint : null),
      },
    })
    // Something is definitely still running, and that is the honest headline.
    assert.equal(verdict.state, "still_running")
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

// --------------------------------------------------------------------------
// End run
// --------------------------------------------------------------------------

test("a run whose process ignores SIGTERM is not reported stopped until it is killed", {
  // Node maps process.kill(..., "SIGTERM") to forceful process termination on
  // Windows, so a JavaScript SIGTERM handler cannot model a stubborn process
  // there. The platform-neutral escalation contract is asserted below with a
  // terminate authority that deliberately leaves the real process alive.
  skip: process.platform === "win32",
}, async () => {
  const target = await startStubborn("escalate")
  const signals: string[] = []
  try {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      terminate: (ref, signal) => {
        signals.push(signal)
        process.kill(ref.pid, signal)
      },
      policy: { gracefulWaitMs: 150, escalationWaitMs: 300, finalWaitMs: 1_500, pollIntervalMs: 25 },
    })

    assert.equal(outcome.state, "stopped")
    assert.ok(outcome.state === "stopped")
    // The report says what it actually took, not a generic success.
    assert.equal(outcome.escalatedToKill, true)
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"])
    await waitGone(target.pid)
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a run that cannot be killed reports stop_failed with the surviving processes", async () => {
  const target = await startStubborn("unkillable")
  const signals: string[] = []
  try {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      // A terminate that does nothing models a process the OS will not let us
      // kill. The stop must fail loudly rather than report success.
      terminate: (_ref, signal) => signals.push(signal),
      policy: { gracefulWaitMs: 60, escalationWaitMs: 60, finalWaitMs: 120, pollIntervalMs: 20 },
    })

    assert.equal(outcome.state, "stop_failed")
    assert.ok(outcome.state === "stop_failed")
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"])
    assert.deepEqual(outcome.survivors.map((ref) => ref.pid), [target.pid])
    assert.match(outcome.reason, /still_running_after_kill/u)
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("an orphaned grandchild keeps the run from being reported stopped", async () => {
  const target = await startStubborn("orphan", true)
  assert.ok(target.orphanPid > 0, "the fixture must have spawned a detached grandchild")
  const orphanFingerprint = readCanonicalProcessStartFingerprint(target.orphanPid)
  assert.ok(orphanFingerprint)
  try {
    // Kill only the direct child, as a naive stop would.
    forceKill(target.pid)
    await target.exited
    await waitGone(target.pid)

    const verdict = verifyCodevalancheRunProcessesStopped({
      processes: [target.ref, { pid: target.orphanPid, startFingerprint: orphanFingerprint, label: "orphan" }],
    })
    assert.equal(verdict.state, "still_running")
    assert.ok(verdict.state === "still_running")
    assert.deepEqual(verdict.survivors.map((ref) => ref.label), ["orphan"])
  } finally {
    forceKill(target.pid, target.orphanPid)
  }
})

test("an orphan is reaped by the escalating stop and only then is the run stopped", async () => {
  const target = await startStubborn("orphan-reaped", true)
  const orphanFingerprint = readCanonicalProcessStartFingerprint(target.orphanPid)
  assert.ok(orphanFingerprint)
  const refs: CodevalancheRunProcessRef[] = [
    target.ref,
    { pid: target.orphanPid, startFingerprint: orphanFingerprint, label: "orphan" },
  ]
  try {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => refs,
      terminate: (ref, signal) => {
        try {
          process.kill(ref.pid, signal)
        } catch {
          // Already gone between listing and signalling.
        }
      },
      policy: { gracefulWaitMs: 150, escalationWaitMs: 300, finalWaitMs: 2_000, pollIntervalMs: 25 },
    })
    assert.equal(outcome.state, "stopped")
    await waitGone(target.pid)
    await waitGone(target.orphanPid)
  } finally {
    forceKill(target.pid, target.orphanPid)
  }
})

test("a run with no process inventory is unverified and sends no signal", async () => {
  const signals: string[] = []
  const outcome = await endCodevalancheRunProcesses({
    requestCancel: async () => {},
    listProcesses: async () => [],
    terminate: (_ref, signal) => signals.push(signal),
    policy: { gracefulWaitMs: 50, escalationWaitMs: 50, finalWaitMs: 50, pollIntervalMs: 10 },
  })
  assert.equal(outcome.state, "stop_unverified")
  assert.ok(outcome.state === "stop_unverified")
  assert.equal(outcome.reason, "process_inventory_empty")
  assert.deepEqual(signals, [])
})

test("a cancel request that fails aborts the stop instead of reporting success", async () => {
  const outcome = await endCodevalancheRunProcesses({
    requestCancel: async () => {
      throw new Error("event log is read-only")
    },
    listProcesses: async () => [],
    terminate: () => {},
    policy: { gracefulWaitMs: 10, escalationWaitMs: 10, finalWaitMs: 10, pollIntervalMs: 5 },
  })
  assert.equal(outcome.state, "stop_failed")
  assert.ok(outcome.state === "stop_failed")
  assert.match(outcome.reason, /cancel_request_failed/u)
})

test("an unverifiable process reports stop_unverified rather than stopped", async () => {
  const target = await startStubborn("unverifiable")
  try {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      terminate: () => {},
      probes: {
        isProcessAlive: () => {
          throw new Error("process table unavailable")
        },
      },
      policy: { gracefulWaitMs: 30, escalationWaitMs: 30, finalWaitMs: 60, pollIntervalMs: 10 },
    })
    assert.equal(outcome.state, "stop_unverified")
    assert.ok(outcome.state === "stop_unverified")
    assert.match(outcome.reason, /liveness_probe_failed/u)
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("a process that exits during the graceful window stops without escalation", async () => {
  const target = await startStubborn("graceful")
  try {
    const outcome = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      terminate: (ref, signal) => {
        // Model a well-behaved agent: it honours the very first signal.
        process.kill(ref.pid, signal === "SIGTERM" ? "SIGKILL" : signal)
      },
      policy: { gracefulWaitMs: 100, escalationWaitMs: 1_500, finalWaitMs: 1_500, pollIntervalMs: 25 },
    })
    assert.equal(outcome.state, "stopped")
    assert.ok(outcome.state === "stopped")
    assert.equal(outcome.escalatedToKill, false)
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})

test("stopping is idempotent: a second End run on an already-dead process still verifies stopped", async () => {
  const target = await startStubborn("idempotent")
  const policy = { gracefulWaitMs: 100, escalationWaitMs: 300, finalWaitMs: 1_500, pollIntervalMs: 25 }
  const terminate = (ref: CodevalancheRunProcessRef, signal: NodeJS.Signals) => {
    try {
      process.kill(ref.pid, signal)
    } catch {
      // Already gone.
    }
  }
  try {
    const first = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      terminate,
      policy,
    })
    assert.equal(first.state, "stopped")

    const second = await endCodevalancheRunProcesses({
      requestCancel: async () => {},
      listProcesses: async () => [target.ref],
      terminate,
      policy,
    })
    assert.equal(second.state, "stopped")
    assert.ok(second.state === "stopped")
    assert.equal(second.escalatedToKill, false, "nothing was alive, so nothing needed killing")
  } finally {
    forceKill(target.pid)
    await target.exited
  }
})
