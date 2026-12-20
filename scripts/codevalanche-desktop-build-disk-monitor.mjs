import { realpathSync, statfsSync, statSync } from "node:fs"
import path from "node:path"
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads"

const WORKER_KIND = "codevalanche-build-disk-monitor@1"
const ACTIVE = 0
const LOCK = 1
const SAMPLES = 2
const FAILURES = 3
const LAST_SAMPLE_AT = 0
const MAX_GAP = 1
const FIRST_VOLUME = 2
const MAX_SAFE_BYTES = BigInt(Number.MAX_SAFE_INTEGER)

function availableBytes(existingPath) {
  const stats = statfsSync(existingPath, { bigint: true })
  if (typeof stats.bsize !== "bigint" || stats.bsize <= 0n || typeof stats.bavail !== "bigint" || stats.bavail < 0n) throw new Error("build disk monitor capacity unavailable")
  const bytes = stats.bsize * stats.bavail
  return bytes > MAX_SAFE_BYTES ? MAX_SAFE_BYTES : bytes
}

function withLock(control, work) {
  const deadline = Date.now() + 5000
  while (Atomics.compareExchange(control, LOCK, 0, 1) !== 0) {
    if (Date.now() >= deadline) throw new Error("build disk monitor synchronization unavailable")
    Atomics.wait(control, LOCK, 1, 50)
  }
  try { return work() }
  finally {
    Atomics.store(control, LOCK, 0)
    Atomics.notify(control, LOCK)
  }
}

function recordGap(values, at) {
  const gap = at - Atomics.load(values, LAST_SAMPLE_AT)
  if (gap > Atomics.load(values, MAX_GAP)) Atomics.store(values, MAX_GAP, gap)
  Atomics.store(values, LAST_SAMPLE_AT, at)
}

function runWorker() {
  const { volumes, intervalMs, controlBuffer, valuesBuffer } = workerData
  const control = new Int32Array(controlBuffer)
  const values = new BigInt64Array(valuesBuffer)
  function sample() {
    const stage = Atomics.load(control, ACTIVE)
    if (stage === 0) return
    const observations = volumes.map(volume => {
      try { return availableBytes(volume.existingPath) }
      catch { return null }
    })
    // Only protect the shared-memory update; a slow filesystem call never
    // holds the lock needed by the synchronous orchestrator.
    if (Atomics.compareExchange(control, LOCK, 0, 1) !== 0) return
    try {
      if (Atomics.load(control, ACTIVE) !== stage) return
      for (let index = 0; index < observations.length; index += 1) {
        const available = observations[index]
        if (available === null) Atomics.add(control, FAILURES, 1)
        else if (available < Atomics.load(values, FIRST_VOLUME + index)) Atomics.store(values, FIRST_VOLUME + index, available)
      }
      Atomics.add(control, SAMPLES, 1)
      recordGap(values, process.hrtime.bigint())
    } finally {
      Atomics.store(control, LOCK, 0)
      Atomics.notify(control, LOCK)
    }
  }
  setInterval(sample, intervalMs)
  parentPort.postMessage({ kind: "ready" })
}

/** Sample volume free space on a worker while the main thread runs spawnSync.
 * Minima include stage boundaries. This is a sampled lower bound on additional
 * disk demand, not an exact process-owned peak: other writers affect statfs,
 * and allocations shorter than maxSampleGapMs can be missed.
 */
export function createCodevalancheBuildDiskMonitor({ volumes, intervalMs = 100 } = {}) {
  if (!Array.isArray(volumes) || volumes.length === 0) throw new TypeError("build disk monitor volumes must be a nonempty array")
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 10 || intervalMs > 60_000) throw new TypeError("build disk monitor intervalMs must be an integer between 10 and 60000")
  const byDevice = new Map()
  for (const volume of volumes) {
    if (typeof volume?.existingPath !== "string" || volume.existingPath.trim().length === 0 || volume.existingPath.includes("\0")) throw new TypeError("build disk monitor volume path must be nonempty")
    const existingPath = realpathSync(path.resolve(volume.existingPath))
    const device = String(statSync(existingPath, { bigint: true }).dev)
    if (!byDevice.has(device)) byDevice.set(device, { device, existingPath })
  }
  const normalized = [...byDevice.values()]
  const controlBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4)
  const valuesBuffer = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * (FIRST_VOLUME + normalized.length))
  const control = new Int32Array(controlBuffer)
  const values = new BigInt64Array(valuesBuffer)
  const worker = new Worker(new URL(import.meta.url), { workerData: { kind: WORKER_KIND, volumes: normalized, intervalMs, controlBuffer, valuesBuffer } })
  let stopped = false
  let stopping
  let current = null
  let nextStage = 1
  let workerFailure = null
  let readySettled = false
  const ready = new Promise((resolve, reject) => {
    worker.on("message", message => {
      if (message?.kind !== "ready" || readySettled) return
      readySettled = true
      worker.unref()
      resolve()
    })
    worker.on("error", error => {
      workerFailure = error
      if (!readySettled) { readySettled = true; reject(error) }
    })
    worker.on("exit", code => {
      if (!stopped) workerFailure = new Error(`build disk monitor worker exited: ${code}`)
      if (!readySettled) { readySettled = true; reject(workerFailure ?? new Error("build disk monitor stopped before ready")) }
    })
  })
  // A caller may start synchronous build work immediately. Observability must
  // not create an unhandled rejection if worker startup fails while blocked.
  void ready.catch(() => {})
  return {
    ready,
    beginStage(name) {
      if (stopped) throw new Error("build disk monitor stopped")
      if (current !== null) throw new Error("build disk monitor stage already active")
      if (typeof name !== "string" || name.trim().length === 0) throw new TypeError("build disk monitor stage name must be nonempty")
      if (nextStage > 2_147_483_647) throw new RangeError("build disk monitor stage limit reached")
      const startAvailable = normalized.map(volume => availableBytes(volume.existingPath))
      const startedAt = process.hrtime.bigint()
      withLock(control, () => {
        Atomics.store(control, SAMPLES, 0)
        Atomics.store(control, FAILURES, 0)
        Atomics.store(values, LAST_SAMPLE_AT, startedAt)
        Atomics.store(values, MAX_GAP, 0n)
        startAvailable.forEach((bytes, index) => Atomics.store(values, FIRST_VOLUME + index, bytes))
        Atomics.store(control, ACTIVE, nextStage)
      })
      current = { name, startedAt, startAvailable }
      nextStage += 1
    },
    endStage() {
      if (current === null) throw new Error("build disk monitor has no active stage")
      const endAvailable = normalized.map(volume => {
        try { return availableBytes(volume.existingPath) }
        catch { return null }
      })
      return withLock(control, () => {
        const endedAt = process.hrtime.bigint()
        recordGap(values, endedAt)
        Atomics.store(control, ACTIVE, 0)
        const intermediateSampleCount = Atomics.load(control, SAMPLES)
        const sampleErrorCount = Atomics.load(control, FAILURES) + endAvailable.filter(bytes => bytes === null).length
        const samplingStatus = sampleErrorCount > 0 || workerFailure ? "partial" : intermediateSampleCount > 0 ? "sampled" : "boundary-only"
        const result = {
          name: current.name,
          durationMs: Number(endedAt - current.startedAt) / 1_000_000,
          sampleIntervalMs: intervalMs,
          intermediateSampleCount,
          sampleErrorCount,
          maxSampleGapMs: Number(Atomics.load(values, MAX_GAP)) / 1_000_000,
          samplingStatus,
          volumes: normalized.map((volume, index) => {
            const start = current.startAvailable[index]
            let min = Atomics.load(values, FIRST_VOLUME + index)
            const end = endAvailable[index]
            if (end !== null && end < min) min = end
            const observedAdditionalBytes = Number(start > min ? start - min : 0n)
            return { ...volume, startAvailableBytes: Number(start), minAvailableBytes: Number(min), endAvailableBytes: end === null ? null : Number(end), additionalPeakBytes: samplingStatus === "sampled" ? observedAdditionalBytes : null, observedAdditionalBytes }
          }),
        }
        current = null
        return result
      })
    },
    stop() {
      if (!stopped) {
        stopped = true
        current = null
        Atomics.store(control, ACTIVE, 0)
        stopping = worker.terminate().then(() => undefined)
      }
      return stopping
    },
  }
}

if (!isMainThread && workerData?.kind === WORKER_KIND) runWorker()
