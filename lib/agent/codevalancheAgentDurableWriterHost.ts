import { createHash } from "node:crypto"
import path from "node:path"
import { createJsonlCodevalancheAgentEventStore, type CodevalancheAgentDurableEventStore } from "./codevalancheAgentDurableEventLog.ts"
import { acquireCodevalancheFileLock, CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS } from "./codevalancheFileLock.ts"
import { readCanonicalProcessStartFingerprint } from "../runtime/processStartIdentity.ts"
import {
  claimCodevalancheAgentRunWorkerLeaseForProcess, isCodevalancheAgentRunWorkerLeaseSnapshot,
  refreshCodevalancheAgentRunWorkerLeaseIfOwned, releaseCodevalancheAgentRunWorkerLeaseIfOwned,
} from "./codevalancheAgentRunWorkerLease.ts"
import { CODEVALANCHE_DURABLE_WRITER_MAX_BYTES, isWriterEvent, isWriterRecord, isWriterRunId, isWriterRuntimeIdentity,
  type WriterOpen, type WriterReply } from "./codevalancheAgentDurableWriterProtocol.ts"

/** Same journal transactions, executed entirely in a distinct, owned PID. */
export function serveCodevalancheAgentDurableWriter(): void {
  let store: CodevalancheAgentDurableEventStore | null = null
  let config: WriterOpen | null = null
  let executionFingerprint: string | null = null
  let releaseWriter: (() => void) | null = null
  let stopped = false
  let closing = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try { releaseWriter?.() } finally { process.exit(0) }
  }
  const send = (reply: WriterReply, finish = false) => {
    if (process.connected && process.send) process.send(reply, () => { if (finish) stop() })
    else stop()
  }
  const reject = (id: number, code: string, outcome: "unknown" | "not_submitted" = "not_submitted") => send({ v: 1, id, ok: false, code, outcome })
  process.on("disconnect", stop)
  process.on("message", value => {
    if (stopped || closing) return
    if (!isWriterRecord(value) || value.v !== 1 || !Number.isSafeInteger(value.id) || Number(value.id) < 0) return reject(-1, "durable_writer_input_invalid")
    const id = Number(value.id)
    let size: number
    try { size = Buffer.byteLength(JSON.stringify(value)) } catch { return reject(id, "durable_writer_input_invalid") }
    if (size > CODEVALANCHE_DURABLE_WRITER_MAX_BYTES) return reject(id, "durable_writer_input_invalid")
    if (value.op === "open") {
      if (store || !isWriterRecord(value.input)) return reject(id, "durable_writer_open_invalid")
      const input = value.input
      if (typeof input.rootDir !== "string" || !path.isAbsolute(input.rootDir)
        || typeof input.createdAt !== "string" || !Number.isFinite(Date.parse(input.createdAt))
        || typeof input.leaseOwnerId !== "string" || !input.leaseOwnerId.trim()
        || input.executionPid !== process.ppid || (input.auditKeyPath !== undefined && typeof input.auditKeyPath !== "string")) {
        return reject(id, "durable_writer_open_invalid")
      }
      try {
        config = input as WriterOpen
        executionFingerprint = readCanonicalProcessStartFingerprint(config.executionPid)
        if (!executionFingerprint) throw new Error("run_worker_process_identity_unavailable")
        store = createJsonlCodevalancheAgentEventStore(config)
        releaseWriter = acquireCodevalancheFileLock({ lockPath: path.join(config.rootDir, "durable.writer.lock"),
          timeoutMs: CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS, onHeld: "durable_writer_owner_lock_held" })
        send({ v: 1, id, ok: true, result: { kind: "opened", processId: process.pid } })
      } catch { reject(id, "durable_writer_open_failed") }
      return
    }
    if (!store || !config) return reject(id, "durable_writer_not_open")
    if (value.op === "close") { closing = true; send({ v: 1, id, ok: true, result: { kind: "closed" } }, true); return }
    if (value.op === "append") {
      if (!isWriterEvent(value.event)) return reject(id, "durable_writer_input_invalid")
      const event = value.event
      try {
        store.append(event)
        const committed = store.listSince?.(event.runId, event.seq - 1).find(candidate => candidate.seq === event.seq)
        if (!committed) throw new Error("durable_writer_commit_unconfirmed")
        send({ v: 1, id, ok: true, result: { kind: "committed", runId: committed.runId, seq: committed.seq,
          sha256: createHash("sha256").update(JSON.stringify(committed)).digest("hex") } })
      } catch { reject(id, "durable_writer_append_failed", "unknown") }
      return
    }
    if (value.op === "lease-claim") {
      if (!isWriterRunId(value.runId) || !isWriterRuntimeIdentity(value.runtimeIdentity)) return reject(id, "durable_writer_input_invalid")
      try {
        const result = claimCodevalancheAgentRunWorkerLeaseForProcess({ rootDir: config.rootDir, runId: value.runId,
          runtimeIdentity: { ownerId: value.runtimeIdentity.ownerId, runtimeInstanceId: value.runtimeIdentity.runtimeInstanceId },
          processId: config.executionPid, processStartFingerprint: executionFingerprint })
        send({ v: 1, id, ok: true, result })
      } catch (error) {
        const held = error instanceof Error && error.message.startsWith("run_worker_lease_held:")
        reject(id, held ? "durable_writer_lease_held" : "durable_writer_lease_failed", held ? "not_submitted" : "unknown")
      }
      return
    }
    if (value.op === "lease-refresh" || value.op === "lease-release") {
      if (!isCodevalancheAgentRunWorkerLeaseSnapshot(value.expected) || value.expected.processId !== config.executionPid
        || value.expected.processStartFingerprint !== executionFingerprint) return reject(id, "durable_writer_lease_identity_refused")
      try {
        const input = { rootDir: config.rootDir, expected: value.expected }
        const status = value.op === "lease-refresh" ? refreshCodevalancheAgentRunWorkerLeaseIfOwned(input) : releaseCodevalancheAgentRunWorkerLeaseIfOwned(input)
        send({ v: 1, id, ok: true, result: { kind: "lease", status } })
      } catch { reject(id, "durable_writer_lease_failed", "unknown") }
      return
    }
    reject(id, "durable_writer_input_invalid")
  })
}
