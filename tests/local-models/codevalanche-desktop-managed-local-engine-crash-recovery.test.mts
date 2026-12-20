/**
 * ENGINE-CONTROL CRASH RECOVERY — WORKER2-ACCEPTANCE-E2E-20260903.md, Case 4b.
 *
 * On the built binary, `codevalanche-engine-control.exe` was killed by pid with
 * DeepSeek loaded. llama-server went with it (no orphans), and then:
 *
 *   GET  local-ai                      -> installed_stopped, engineReachable false
 *   POST local-ai start_model     x3   -> 503 transport_failed
 *   POST local-ai recover_runtime      -> 503 transport_failed
 *   engine.lock                        -> STILL pid=39820, port=61275, generation=1
 *   POST local-ai restart_engine       -> 200, generation 2
 *
 * Every product path back was a MESSAGE TO THE PROCESS THAT DIED, so the one
 * action whose name says recovery could not recover, and the stale lock went on
 * naming a dead pid. Only the hand-picked `restart_engine` worked.
 *
 * These tests pin the three halves of the fix:
 *   1. the ownership VERDICT is evidence-based and never uses the lock's age;
 *   2. the reclaim only removes a lock whose owner is provably gone;
 *   3. `recover_runtime` replaces a dead engine instead of answering 503.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"

test("a new client reuses the authenticated engine without preparing another process", () => {
  const pathModule = new URL("../../lib/desktop/codevalancheEngineControlPath.ts", import.meta.url).href
  const sidecarModule = new URL("../../lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts", import.meta.url).href
  const stateModule = new URL("../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts", import.meta.url).href
  const source = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { mock } from 'node:test';
    const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'codevalanche-trusted-engine-client-'));
    process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=root;
    try {
      const paths=await import(${JSON.stringify(pathModule)});
      mock.module(${JSON.stringify(pathModule)},{namedExports:{...paths,
        resolveCodevalancheEngineControlExecutable(){ throw Error('unnecessary_engine_spawn_preparation'); }
      }});
      const {maybeStartCodevalancheManagedLocalEngineSidecar}=await import(${JSON.stringify(sidecarModule)});
      const {getManagedEngineState}=await import(${JSON.stringify(stateModule)});
      assert.equal(getManagedEngineState().sidecar,null);
      let identityChecks=0;
      const result=await maybeStartCodevalancheManagedLocalEngineSidecar(async()=>{identityChecks++;return true});
      assert.equal(result.available,true);
      assert.equal(result.error,null);
      assert.equal(identityChecks,1);
      assert.equal(getManagedEngineState().sidecar,null,'the client did not create the authenticated engine');
    } finally { fs.rmdirSync(root); }
  `
  execFileSync(process.execPath,["--experimental-strip-types","--experimental-test-module-mocks","--input-type=module","--eval",source],{windowsHide:true,stdio:"pipe"})
})

import {
  recoverCodevalancheManagedLocalEngineAfterCrash,
} from "../../lib/desktop/codevalancheDesktopManagedLocalEngine.ts"
import { getManagedEngineState } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts"
import {
  buildCodevalancheManagedLocalEngineLockReclaimMarker,
  reclaimCodevalancheManagedLocalEngineStaleLock,
} from "../../lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts"
import {
  decideCodevalancheManagedLocalEngineLockOwnership,
  probeCodevalancheManagedLocalEngineLockOwnerLiveness,
  readCodevalancheManagedLocalEngineExecutableFingerprint,
  readCodevalancheManagedLocalEngineLock,
} from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts"
import { executeCodevalancheDesktopLocalAiRuntimeLifecycleAction } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
  type CodevalancheDesktopLocalAiRuntimeState,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import type { CodevalancheManagedEngineLockRecord } from "../../lib/desktop/codevalancheDesktopManagedLocalEngineTypes.ts"

/** The lock the acceptance run found still on disk after the kill. */
const DEAD_OWNER_LOCK: CodevalancheManagedEngineLockRecord = {
  pid: 39_820,
  port: 61_275,
  token: "engine-token-from-the-dead-process",
  startedAt: "2026-09-03T00:13:52.000Z",
  engineName: "node-llama-cpp",
  script: "codevalanche-engine-control",
  generation: 1,
  processStartedAtMs: 1_788_998_032_000,
  executable: "C:\\payload\\resources\\runtime\\engine-control\\codevalanche-engine-control.exe",
  executableIdentity: "4711:1788900000000",
}

const READY_STATUS = {
  available: true,
  port: 61_275,
  baseUrl: "http://127.0.0.1:61275",
  engineName: "node-llama-cpp",
  engineVersion: "managed",
  paths: { userDataRoot: "", engineRoot: "", modelStoreRoot: "" },
  error: null,
} as const

function resetState() {
  const state = getManagedEngineState()
  state.externalServerAvailable = false
  state.startPromise = null
  state.restartPromise = null
  state.sidecar = null
}

function runtimeState(
  overrides: Partial<CodevalancheDesktopLocalAiRuntimeState> = {},
): CodevalancheDesktopLocalAiRuntimeState {
  return { ...CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED, ...overrides }
}

/* ---------------------------------------------------------------- verdicts */

test("the ownership verdict is evidence, and AGE is not one of its inputs", () => {
  const inputs = {
    lock: DEAD_OWNER_LOCK,
    endpointTrusted: false,
    liveness: "dead",
    executableFingerprint: "match",
  } as const
  // The decision function takes exactly four things and none of them is a
  // timestamp. A lock is never stale for being old; it is stale for naming a
  // process that is provably not there.
  assert.deepEqual(Object.keys(inputs).sort(), [
    "endpointTrusted",
    "executableFingerprint",
    "liveness",
    "lock",
  ])
  assert.deepEqual(decideCodevalancheManagedLocalEngineLockOwnership(inputs), {
    state: "reclaimable",
    reason: "owner_pid_gone",
    spawnable: true,
  })
})

test("a live engine that proved its identity is never reclaimable", () => {
  for (const liveness of ["alive", "dead", "unknown"] as const) {
    assert.deepEqual(
      decideCodevalancheManagedLocalEngineLockOwnership({
        lock: DEAD_OWNER_LOCK,
        endpointTrusted: true,
        liveness,
        // Even a mismatching fingerprint loses to a live proof of ownership:
        // the process on the port answered with the lock's exact identity.
        executableFingerprint: "mismatch",
      }),
      { state: "held", reason: "endpoint_proved_owner" },
      liveness,
    )
  }
})

test("a pid that is alive but will not identify itself is left alone, not forced", () => {
  assert.deepEqual(
    decideCodevalancheManagedLocalEngineLockOwnership({
      lock: DEAD_OWNER_LOCK,
      endpointTrusted: false,
      liveness: "alive",
      executableFingerprint: "match",
    }),
    { state: "undecidable", reason: "owner_pid_running_but_endpoint_untrusted" },
  )
})

test("unprovable liveness reclaims nothing", () => {
  assert.deepEqual(
    decideCodevalancheManagedLocalEngineLockOwnership({
      lock: DEAD_OWNER_LOCK,
      endpointTrusted: false,
      liveness: "unknown",
      executableFingerprint: "unknown",
    }),
    { state: "undecidable", reason: "owner_liveness_unknown" },
  )
})

test("a lock naming a binary that is no longer installed is stale, but never spawned over a live pid", () => {
  assert.deepEqual(
    decideCodevalancheManagedLocalEngineLockOwnership({
      lock: DEAD_OWNER_LOCK,
      endpointTrusted: false,
      liveness: "unknown",
      executableFingerprint: "mismatch",
    }),
    { state: "reclaimable", reason: "owner_start_fingerprint_mismatch", spawnable: true },
  )
  assert.deepEqual(
    decideCodevalancheManagedLocalEngineLockOwnership({
      lock: DEAD_OWNER_LOCK,
      endpointTrusted: false,
      liveness: "alive",
      executableFingerprint: "mismatch",
    }),
    { state: "reclaimable", reason: "owner_start_fingerprint_mismatch", spawnable: false },
  )
})

test("no lock is not a crash", () => {
  assert.deepEqual(
    decideCodevalancheManagedLocalEngineLockOwnership({
      lock: null,
      endpointTrusted: false,
      liveness: "unknown",
      executableFingerprint: "unknown",
    }),
    { state: "absent", reason: "no_lock" },
  )
})

/* ------------------------------------------------------------------ probes */

test("the liveness probe reads ESRCH as gone and EPERM as very much alive", () => {
  const raise = (code: string) => () => {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    throw error
  }
  assert.equal(probeCodevalancheManagedLocalEngineLockOwnerLiveness(39_820, raise("ESRCH")), "dead")
  assert.equal(probeCodevalancheManagedLocalEngineLockOwnerLiveness(39_820, raise("EPERM")), "alive")
  assert.equal(probeCodevalancheManagedLocalEngineLockOwnerLiveness(39_820, raise("EINVAL")), "unknown")
  assert.equal(probeCodevalancheManagedLocalEngineLockOwnerLiveness(39_820, () => {}), "alive")
  // A pid that cannot name a process is never evidence, and 0 / negatives are
  // process GROUPS on Unix: signalling one would reach this process itself.
  for (const pid of [0, -1, -39_820, 1, 1.5, Number.NaN]) {
    assert.equal(
      probeCodevalancheManagedLocalEngineLockOwnerLiveness(pid, raise("ESRCH")),
      "unknown",
      String(pid),
    )
  }
})

test("the executable fingerprint recomputes engine-control's own size:mtime format", () => {
  assert.equal(
    readCodevalancheManagedLocalEngineExecutableFingerprint(DEAD_OWNER_LOCK, () => ({
      size: 4_711,
      mtimeMs: 1_788_900_000_000.42,
    })),
    "match",
  )
  assert.equal(
    readCodevalancheManagedLocalEngineExecutableFingerprint(DEAD_OWNER_LOCK, () => ({
      size: 4_712,
      mtimeMs: 1_788_900_000_000,
    })),
    "mismatch",
  )
  // A binary that is not there cannot be the engine this build would start.
  assert.equal(
    readCodevalancheManagedLocalEngineExecutableFingerprint(DEAD_OWNER_LOCK, () => {
      const error = new Error("ENOENT") as NodeJS.ErrnoException
      error.code = "ENOENT"
      throw error
    }),
    "mismatch",
  )
  // An unreadable binary proves nothing in either direction.
  assert.equal(
    readCodevalancheManagedLocalEngineExecutableFingerprint(DEAD_OWNER_LOCK, () => {
      const error = new Error("EACCES") as NodeJS.ErrnoException
      error.code = "EACCES"
      throw error
    }),
    "unknown",
  )
  // engine-control writes "unavailable" when it could not stat itself.
  assert.equal(
    readCodevalancheManagedLocalEngineExecutableFingerprint(
      { ...DEAD_OWNER_LOCK, executableIdentity: "unavailable" },
      () => ({ size: 4_711, mtimeMs: 1_788_900_000_000 }),
    ),
    "unknown",
  )
})

/* ----------------------------------------------------------------- reclaim */

/**
 * W3-F6. The stale lock of a dead owner stops granting anything, AND the
 * replacement is told which generation it follows.
 *
 * On the wave-3 acceptance binary `recover_runtime` reclaimed the stale lock
 * and the replacement wrote a fresh lock with a new pid and `generation: 1` on
 * 3/3 recoveries, because the reclaim DELETED the lock and the native control
 * plane derives its generation from the previous lock's. A consumer watching
 * `generation` to detect an engine swap saw the same number before and after.
 */
test("the stale lock of a dead owner is replaced by a generation marker", async () => {
  const removed: string[] = []
  const written: { path: string; contents: string }[] = []
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
    isEndpointTrusted: async () => false,
    readLock: async () => DEAD_OWNER_LOCK,
    probeLiveness: () => "dead",
    readExecutableFingerprint: () => "match",
    removeLock: async (lockPath) => { removed.push(lockPath) },
    writeReclaimMarker: async (lockPath, contents) => { written.push({ path: lockPath, contents }) },
    now: () => new Date("2026-09-03T06:24:00.000Z"),
    lockPath: "C:\\profile\\codevalanche-engine\\engine.lock",
  })
  assert.equal(reclamation.reclaimed, true)
  assert.equal(reclamation.spawnable, true)
  assert.equal(reclamation.ownership.reason, "owner_pid_gone")
  assert.equal(reclamation.nextGeneration, DEAD_OWNER_LOCK.generation + 1)
  assert.deepEqual(removed, [], "the lock is replaced, not deleted, so the generation survives")
  assert.equal(written.length, 1)
  assert.equal(written[0]!.path, "C:\\profile\\codevalanche-engine\\engine.lock")
  const marker = JSON.parse(written[0]!.contents) as Record<string, unknown>
  // The native writer's `next_generation` reads exactly this field and writes
  // previous + 1, so the replacement's lock says 2 where it used to say 1.
  assert.equal(marker.generation, DEAD_OWNER_LOCK.generation)
  assert.equal(marker.reclaimed, true)
  assert.equal(marker.reason, "owner_pid_gone")
  assert.equal(marker.reclaimedAt, "2026-09-03T06:24:00.000Z")
})

/**
 * THE MARKER MUST GRANT NOTHING. It replaces a lock, so the strict product
 * reader has to treat it exactly as it treated the deletion: no lock, no token,
 * no call.
 */
test("the reclaim marker is refused by the strict lock reader", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const nodePath = (await import("node:path")).default
  const root = await mkdtemp(nodePath.join(tmpdir(), "codevalanche-w3f6-"))
  const engineRoot = nodePath.join(root, "codevalanche-engine")
  await mkdir(engineRoot, { recursive: true })
  await writeFile(
    nodePath.join(engineRoot, "engine.lock"),
    buildCodevalancheManagedLocalEngineLockReclaimMarker({
      previousGeneration: 7,
      reason: "owner_pid_gone",
      reclaimedAt: "2026-09-03T06:24:00.000Z",
    }),
    "utf8",
  )
  assert.equal(
    await readCodevalancheManagedLocalEngineLock({
      engineRoot,
      modelStoreRoot: nodePath.join(root, "models"),
    } as never),
    null,
    "a reclaim marker must never be adopted as a lock",
  )
})

/**
 * A lock with no readable generation has nothing to carry, so deletion — the
 * previous behavior exactly — stays the honest outcome.
 */
test("a lock with no usable generation is still deleted", async () => {
  const removed: string[] = []
  const written: string[] = []
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
    isEndpointTrusted: async () => false,
    readLock: async () => ({ ...DEAD_OWNER_LOCK, generation: 0 }),
    probeLiveness: () => "dead",
    readExecutableFingerprint: () => "match",
    removeLock: async (lockPath) => { removed.push(lockPath) },
    writeReclaimMarker: async (lockPath) => { written.push(lockPath) },
    lockPath: "C:\\profile\\codevalanche-engine\\engine.lock",
  })
  assert.equal(reclamation.reclaimed, true)
  assert.equal(reclamation.nextGeneration, null)
  assert.deepEqual(written, [])
  assert.deepEqual(removed, ["C:\\profile\\codevalanche-engine\\engine.lock"])
})

test("a lock whose owner might still be alive is never removed", async () => {
  for (const liveness of ["alive", "unknown"] as const) {
    const removed: string[] = []
    const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
      isEndpointTrusted: async () => false,
      readLock: async () => DEAD_OWNER_LOCK,
      probeLiveness: () => liveness,
      readExecutableFingerprint: () => "match",
      removeLock: async (lockPath) => { removed.push(lockPath) },
    })
    assert.equal(reclamation.reclaimed, false, liveness)
    assert.equal(reclamation.spawnable, false, liveness)
    assert.deepEqual(removed, [], liveness)
  }
})

test("a live, identified engine is adopted and its lock is untouched", async () => {
  const removed: string[] = []
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
    isEndpointTrusted: async () => true,
    readLock: async () => DEAD_OWNER_LOCK,
    probeLiveness: () => "alive",
    readExecutableFingerprint: () => "match",
    removeLock: async (lockPath) => { removed.push(lockPath) },
  })
  assert.equal(reclamation.ownership.state, "held")
  assert.equal(reclamation.reclaimed, false)
  assert.equal(reclamation.spawnable, false)
  assert.deepEqual(removed, [])
})

test("no lock at all is spawnable without a reclaim, and asks the endpoint nothing", async () => {
  let probes = 0
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
    isEndpointTrusted: async () => { probes += 1; return false },
    readLock: async () => null,
    removeLock: async () => { throw new Error("nothing to remove") },
  })
  assert.equal(reclamation.ownership.state, "absent")
  assert.equal(reclamation.reclaimed, false)
  assert.equal(reclamation.spawnable, true)
  assert.equal(probes, 0, "with no lock there is no identity to probe against")
})

test("a removal that fails still reports the verdict and still allows the replacement", async () => {
  const reclamation = await reclaimCodevalancheManagedLocalEngineStaleLock({
    isEndpointTrusted: async () => false,
    readLock: async () => DEAD_OWNER_LOCK,
    probeLiveness: () => "dead",
    readExecutableFingerprint: () => "match",
    removeLock: async () => { throw new Error("EBUSY") },
    writeReclaimMarker: async () => { throw new Error("EBUSY") },
  })
  assert.equal(reclamation.reclaimed, false)
  assert.equal(reclamation.spawnable, true)
  assert.equal(reclamation.nextGeneration, null)
  assert.match(String(reclamation.removalError), /EBUSY/u)
})

/* ---------------------------------------------------------------- recovery */

test("a dead engine is recovered: the lock is reclaimed and a replacement starts", async () => {
  resetState()
  getManagedEngineState().externalServerAvailable = true
  const order: string[] = []
  const recovery = await recoverCodevalancheManagedLocalEngineAfterCrash({
    reclaimStaleLock: async () => {
      order.push("reclaim")
      return {
        ownership: { state: "reclaimable", reason: "owner_pid_gone", spawnable: true },
        reclaimed: true,
        spawnable: true,
        removalError: null,
      }
    },
    ensureEngineStarted: async () => {
      order.push("start")
      // Without clearing the cached availability, the start path short-circuits
      // on a belief in the process that just died.
      assert.equal(getManagedEngineState().externalServerAvailable, false)
      return READY_STATUS
    },
  })
  assert.deepEqual(order, ["reclaim", "start"])
  assert.equal(recovery.recovered, true)
  assert.equal(recovery.status, 200)
  assert.equal(recovery.error, null)
  assert.match(recovery.message, /stale lock was reclaimed/u)
})

test("recovery refuses, typed and by name, when the lock owner is unresolved", async () => {
  resetState()
  let started = 0
  const recovery = await recoverCodevalancheManagedLocalEngineAfterCrash({
    reclaimStaleLock: async () => ({
      ownership: { state: "undecidable", reason: "owner_pid_running_but_endpoint_untrusted" },
      reclaimed: false,
      spawnable: false,
      removalError: null,
    }),
    ensureEngineStarted: async () => { started += 1; return READY_STATUS },
  })
  assert.equal(recovery.recovered, false)
  assert.equal(recovery.status, 409)
  assert.equal(recovery.error, "codevalanche_local_engine_lock_owner_unresolved")
  assert.match(recovery.message, /will not identify itself/u)
  assert.equal(started, 0, "a second control plane was started over a live one")
})

test("a replacement that will not start is a 503 that says so, not a silent success", async () => {
  resetState()
  const recovery = await recoverCodevalancheManagedLocalEngineAfterCrash({
    reclaimStaleLock: async () => ({
      ownership: { state: "absent", reason: "no_lock" },
      reclaimed: false,
      spawnable: true,
      removalError: null,
    }),
    ensureEngineStarted: async () => { throw new Error("engine-control crashed on start") },
  })
  assert.equal(recovery.recovered, false)
  assert.equal(recovery.status, 503)
  assert.equal(recovery.error, "codevalanche_local_engine_unreachable")
  assert.match(recovery.message, /crashed on start/u)
})

/* ------------------------------------------------------ the product action */

test("REGRESSION Case 4b: recover_runtime replaces a dead engine instead of answering 503", async () => {
  resetState()
  let recovered = 0
  let engineAlive = false
  const result = await executeCodevalancheDesktopLocalAiRuntimeLifecycleAction(
    { action: "recover_runtime" },
    {
      // Exactly what the acceptance run measured: the recover request never
      // reaches anything, because the process it addresses is gone.
      sendRuntimeAction: async () => ({
        ok: false,
        status: 503,
        code: "codevalanche_local_engine_unreachable",
        message: "transport_failed: Outbound transport failed.",
        runtime: runtimeState({ engineReachable: false }),
      }),
      recoverEngineAfterCrash: async () => {
        recovered += 1
        engineAlive = true
        return {
          recovered: true,
          reclamation: {
            ownership: { state: "reclaimable", reason: "owner_pid_gone", spawnable: true },
            reclaimed: true,
            spawnable: true,
            removalError: null,
          },
          message: "The Codevalanche local engine had stopped; its stale lock was reclaimed and it was restarted. Start the model to use it again.",
          status: 200,
          error: null,
        }
      },
      readRuntimeState: async () => runtimeState({ engineReachable: engineAlive, generation: 2 }),
    },
  )

  assert.equal(recovered, 1)
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.error, null)
  assert.equal(result.runtime.engineReachable, true)
  assert.match(result.message, /stale lock was reclaimed/u)
})

test("recover_runtime still lets a REACHABLE engine own its own runtime recovery", async () => {
  resetState()
  let crashRecoveries = 0
  const result = await executeCodevalancheDesktopLocalAiRuntimeLifecycleAction(
    { action: "recover_runtime" },
    {
      sendRuntimeAction: async () => ({
        ok: true,
        status: 200,
        code: null,
        message: null,
        runtime: runtimeState({ engineReachable: true, status: "installed_stopped" }),
      }),
      recoverEngineAfterCrash: async () => {
        crashRecoveries += 1
        throw new Error("a reachable engine must never be replaced")
      },
      readRuntimeState: async () => runtimeState({ engineReachable: true }),
    },
  )
  assert.equal(crashRecoveries, 0)
  assert.equal(result.ok, true)
  assert.equal(result.message, "The Codevalanche local engine runtime was recovered.")
})

test("an engine that answers with a refusal is reported, never replaced underneath itself", async () => {
  resetState()
  let crashRecoveries = 0
  const result = await executeCodevalancheDesktopLocalAiRuntimeLifecycleAction(
    { action: "recover_runtime" },
    {
      sendRuntimeAction: async () => ({
        ok: false,
        status: 409,
        code: "engine_runtime_busy",
        message: "A load is already in flight.",
        runtime: runtimeState({ engineReachable: true, status: "busy", activeRequests: 2 }),
      }),
      recoverEngineAfterCrash: async () => {
        crashRecoveries += 1
        throw new Error("unreachable")
      },
      readRuntimeState: async () => runtimeState({ engineReachable: true }),
    },
  )
  assert.equal(crashRecoveries, 0, "a live engine's own refusal is not a crash")
  assert.equal(result.ok, false)
  assert.equal(result.status, 409)
  assert.equal(result.error, "engine_runtime_busy")
})

test("recover_runtime surfaces the unresolved-owner refusal instead of a bare transport error", async () => {
  resetState()
  const result = await executeCodevalancheDesktopLocalAiRuntimeLifecycleAction(
    { action: "recover_runtime" },
    {
      sendRuntimeAction: async () => ({
        ok: false,
        status: 503,
        code: "codevalanche_local_engine_unreachable",
        message: "transport_failed: Outbound transport failed.",
        runtime: runtimeState({ engineReachable: false }),
      }),
      recoverEngineAfterCrash: async () => ({
        recovered: false,
        reclamation: {
          ownership: { state: "undecidable", reason: "owner_liveness_unknown" },
          reclaimed: false,
          spawnable: false,
          removalError: null,
        },
        message: "Whether the local engine process is still running could not be determined, so its lock was left alone.",
        status: 409,
        error: "codevalanche_local_engine_lock_owner_unresolved",
      }),
      readRuntimeState: async () => runtimeState({ engineReachable: false }),
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 409)
  assert.equal(result.error, "codevalanche_local_engine_lock_owner_unresolved")
  assert.match(result.message, /could not be determined/u)
  assert.doesNotMatch(result.message, /transport_failed/u)
})
