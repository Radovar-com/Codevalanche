// A sidecar killed while one of a streamed chunk's fsyncs is still on the thread pool.
// The kill is SIGKILL, so no `exit` drain runs: the journal is left exactly as the
// streamed append had written it when that fsync was handed off.
// N24 (13 Oct 2026), CODEVALANCHE_CRASH_MODE=exit: a CLEAN exit instead, while a writer
// awaits `settleQueuedStreamedAppends` and one chunk is suspended on the pool; the
// `exit` drain writes every queued chunk, as it did before.
import fs from "node:fs"

import { createJsonlCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const rootDir = String(process.env.CODEVALANCHE_CRASH_ROOT || "")
const ownerId = String(process.env.CODEVALANCHE_CRASH_OWNER || "")
const killAtPoolFsync = Number(process.env.CODEVALANCHE_CRASH_POOL_FSYNC || "0")
const prefix = JSON.parse(String(process.env.CODEVALANCHE_CRASH_PREFIX || "[]")) as CodevalancheAgentEvent[]
const chunk = JSON.parse(String(process.env.CODEVALANCHE_CRASH_EVENT || "null")) as CodevalancheAgentEvent
const exitMode = process.env.CODEVALANCHE_CRASH_MODE === "exit"
if (!rootDir || !ownerId || (!killAtPoolFsync && !exitMode) || !chunk) throw new Error("codevalanche_streamed_crash_fixture_input_missing")

const store = createJsonlCodevalancheAgentEventStore({
  rootDir,
  createdAt: "fixture-existing-log",
  leaseOwnerId: ownerId,
  leaseTtlMs: 60_000,
})
for (const event of prefix) store.append(event)

if (exitMode) {
  const chunks = JSON.parse(String(process.env.CODEVALANCHE_CRASH_EVENTS || "[]")) as CodevalancheAgentEvent[]
  let handedOff = 0
  // The pool never answers: the first chunk stays suspended at its first fsync.
  ;(fs as unknown as { fsync: typeof fs.fsync }).fsync = (() => { handedOff += 1 }) as unknown as typeof fs.fsync
  for (const queued of chunks) store.appendStreamed!(queued)
  void store.settleQueuedStreamedAppends!().then(() => fs.writeSync(1, "settled before exit\n"))
  while (handedOff === 0) await new Promise((resolve) => setImmediate(resolve))
  fs.writeSync(1, `exiting with ${handedOff} in flight\n`)
  process.exit(0)
}

const originalFsync = fs.fsync
let poolFsyncs = 0
;(fs as unknown as { fsync: typeof fs.fsync }).fsync = ((fd: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
  poolFsyncs += 1
  if (poolFsyncs === killAtPoolFsync) process.kill(process.pid, "SIGKILL")
  return originalFsync(fd, callback)
}) as typeof fs.fsync

store.appendStreamed!(chunk)
await store.settleStreamedAppends!()
process.stdout.write(`completed after ${poolFsyncs} pool fsyncs\n`)
