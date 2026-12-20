import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { check, lock } from "proper-lockfile"

import { disposeAllKernelHosts } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import {
  withRecoverableFileLock,
  type RecoverableFileLockOptions,
} from "../../lib/codevalanche/workspace/recoverableFileLock.ts"

test("async workspace file-lock ownership has one executable authority: Rust", async () => {
  const [wrapper, request, capability, kernels, lockKernel] = await Promise.all([
    readFile("lib/codevalanche/workspace/recoverableFileLock.ts", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-host-api/src/request.rs", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-host-api/src/capability.rs", "utf8"),
    readFile("desktop/native/rust/codevalanche-native-host/src/kernels.rs", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-fs-journal/src/lock.rs", "utf8"),
  ])

  const generated = await readFile("lib/generated/contracts/host-api-selected/selected-operations.ts", "utf8")
  for (const type of ["fsLockTryAcquire", "fsLockHeartbeat", "fsLockRelease"]) {
    assert.match(wrapper, new RegExp(`type:\\s*["']${type}["']`, "u"))
    assert.match(generated, new RegExp(`readonly type:\\s*["']${type}["']`, "u"))
  }
  assert.doesNotMatch(wrapper, /releaseLock\s*=\s*await\s+lock\(options\.lockPath/u)
  assert.match(request, /FsLockTryAcquire/u)
  assert.match(capability, /HostRequest::FsLockTryAcquire[\s\S]*KernelCapability::WorkspaceWrite/u)
  assert.match(kernels, /try_acquire_directory/u)
  assert.match(kernels, /file_locks:\s*Arc<Mutex<HashMap/u)
  assert.match(lockKernel, /FILE_FLAG_DELETE_ON_CLOSE/u)
  assert.match(lockKernel, /pub fn try_acquire_directory/u)
})

test("native and incumbent holders exclude each other on the same compatibility path", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-native-file-lock-"))
  const lockPath = path.join(root, "state.json.lock")
  t.after(async () => {
    await disposeAllKernelHosts()
    await rm(root, { recursive: true, force: true })
  })

  await withRecoverableFileLock(options(lockPath), async () => {
    assert.equal(await check(lockPath, {
      lockfilePath: lockPath,
      realpath: false,
      stale: 30_000,
    }), true)
    await assert.rejects(
      lock(lockPath, { lockfilePath: lockPath, realpath: false, stale: 30_000, retries: 0 }),
      { code: "ELOCKED" },
    )
  })

  const releaseIncumbent = await lock(lockPath, {
    lockfilePath: lockPath,
    realpath: false,
    stale: 30_000,
    retries: 0,
  })
  let entered = false
  if (process.platform === "win32") {
    // Since 5 Dec (b7b8459558) a native contender on Windows reclaims a lock directory that no
    // native holder has open, at any age: a crashed native holder leaves exactly such a directory,
    // and an incumbent proper-lockfile holder keeps no handle on it, so the two cannot be told
    // apart. The incumbent therefore does not exclude the native side there, and it must not wedge:
    // the native holder runs, and the incumbent's release then finds its directory taken.
    await withRecoverableFileLock(options(lockPath, 80), async () => {
      entered = true
    })
    assert.equal(entered, true)
    await releaseIncumbent().catch(() => undefined)
    return
  }
  await assert.rejects(
    withRecoverableFileLock(options(lockPath, 80), async () => {
      entered = true
    }),
    /test_file_lock_timeout/u,
  )
  assert.equal(entered, false)
  await releaseIncumbent()
})

test("native heartbeat stays visible to an incumbent waiter beyond staleMs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-native-file-heartbeat-"))
  const lockPath = path.join(root, "state.json.lock")
  t.after(async () => {
    await disposeAllKernelHosts()
    await rm(root, { recursive: true, force: true })
  })

  await withRecoverableFileLock({ ...options(lockPath), staleMs: 2_000 }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_300))
    assert.equal(await check(lockPath, {
      lockfilePath: lockPath,
      realpath: false,
      stale: 2_000,
    }), true)
  })
})

test("aborting a busy acquisition cannot leave a later native lease behind", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-native-file-abort-"))
  const lockPath = path.join(root, "state.json.lock")
  t.after(async () => {
    await disposeAllKernelHosts()
    await rm(root, { recursive: true, force: true })
  })
  const releaseIncumbent = await lock(lockPath, {
    lockfilePath: lockPath,
    realpath: false,
    stale: 30_000,
    retries: 0,
  })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 25)
  await assert.rejects(
    withRecoverableFileLock({ ...options(lockPath), signal: controller.signal }, async () => {
      throw new Error("aborted callback entered")
    }),
    /abort/u,
  )
  await releaseIncumbent()

  let entered = false
  await withRecoverableFileLock(options(lockPath), async () => {
    entered = true
  })
  assert.equal(entered, true)
})

function options(lockPath: string, timeoutMs = 5_000): RecoverableFileLockOptions {
  return {
    lockPath,
    timeoutMs,
    staleMs: 30_000,
    retryMs: 5,
    isLegacyOwnerAlive: () => false,
    createTimeoutError: () => new Error("test_file_lock_timeout"),
  }
}
