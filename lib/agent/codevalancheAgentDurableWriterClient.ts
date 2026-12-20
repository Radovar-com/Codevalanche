import { getEnvironment } from '../config/environment.ts'
import path from "node:path"
import { spawnCodevalancheBackgroundProcess } from "../desktop/platform/codevalancheBackgroundProcess.ts"
import { buildCodevalancheDesktopProcessLaunchPlan } from "../desktop/codevalancheDesktopProcessLaunchAuthority.ts"
import {
  CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV,
  CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH_ENV,
} from "../desktop/codevalancheDesktopSidecarLaunchEnvironment.ts"
import { CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS } from "./codevalancheFileLock.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { isCodevalancheAgentRunWorkerLeaseSnapshot, type CodevalancheAgentRunWorkerLeaseSnapshot } from "./codevalancheAgentRunWorkerLease.ts"
import {
  CODEVALANCHE_DURABLE_WRITER_MAX_BYTES, CODEVALANCHE_DURABLE_WRITER_MAX_EVENTS,
  CODEVALANCHE_DURABLE_WRITER_MAX_REPLY_BYTES, CodevalancheDurableWriterError,
  isWriterEvent, isWriterRecord, isWriterRunId, isWriterRuntimeIdentity,
  type CommittedEventReceipt, type LeaseMutationReceipt, type WriterAdmission, type WriterCommand, type WriterReply,
} from "./codevalancheAgentDurableWriterProtocol.ts"

export type CodevalancheAgentDurableWriter = {
  readonly processId: number
  tryAppend(event: CodevalancheAgentEvent): WriterAdmission<CommittedEventReceipt>
  tryClaimWorkerLease(input: { runId: string; runtimeIdentity: { ownerId: string; runtimeInstanceId: string } }): WriterAdmission<CodevalancheAgentRunWorkerLeaseSnapshot>
  tryRefreshWorkerLease(expected: CodevalancheAgentRunWorkerLeaseSnapshot): WriterAdmission<LeaseMutationReceipt>
  tryReleaseWorkerLease(expected: CodevalancheAgentRunWorkerLeaseSnapshot): WriterAdmission<LeaseMutationReceipt>
  flush(): Promise<void>
  close(): Promise<void>
  stats(): { pendingEvents: number; pendingBytes: number; limitEvents: number; limitBytes: number }
}
export type CodevalancheDurableWriterInput = {
  rootDir: string; createdAt: string; leaseOwnerId: string; workerFile: string
  auditKeyPath?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv
}
function deferred<T>() {
  const value = Promise.withResolvers<T>()
  // A caller that abandons a receipt still cannot crash the host with an unhandled rejection.
  void value.promise.catch(() => undefined)
  return value
}
type Entry = { id: number; frame: string; bytes: number; result: ReturnType<typeof deferred<unknown>> }
type Scope = Map<string, { signature: string; opening: Promise<CodevalancheAgentDurableWriter> }>
const OWNER = Symbol.for("codevalanche.agent.durableWriter.v2")
function owners(): Scope {
  const target = globalThis as typeof globalThis & { [OWNER]?: Scope }
  return target[OWNER] ??= new Map()
}
function rootKey(rootDir: string): string {
  const value = path.resolve(rootDir)
  return process.platform === "win32" ? value.toLowerCase() : value
}
/** Legacy writers must not overtake the FIFO owned by an opted-in asynchronous writer. */
export function assertCodevalancheDurableWriterAllowsSyncAppend(rootDir: string): void {
  if (owners().has(rootKey(rootDir))) throw new CodevalancheDurableWriterError("durable_writer_requires_awaitable_append", "not_submitted")
}

export function openCodevalancheAgentDurableWriter(input: CodevalancheDurableWriterInput): Promise<CodevalancheAgentDurableWriter> {
  if (!path.isAbsolute(input.rootDir) || !path.isAbsolute(input.workerFile) || !input.leaseOwnerId.trim()
    || !Number.isFinite(Date.parse(input.createdAt)) || (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0))) {
    return Promise.reject(new CodevalancheDurableWriterError("durable_writer_input_invalid", "not_submitted"))
  }
  const key = rootKey(input.rootDir)
  const signature = JSON.stringify([input.workerFile, input.leaseOwnerId, input.auditKeyPath ?? null, input.timeoutMs ?? null])
  const existing = owners().get(key)
  if (existing) return existing.signature === signature ? existing.opening
    : Promise.reject(new CodevalancheDurableWriterError("durable_writer_owner_conflict", "not_submitted"))
  const opened = deferred<CodevalancheAgentDurableWriter>()
  const record = { signature, opening: opened.promise }
  owners().set(key, record)
  const forget = () => { if (owners().get(key) === record) owners().delete(key) }
  try { startWriter(input, opened, forget) } catch (error) { forget(); opened.reject(error) }
  return opened.promise
}

function startWriter(input: CodevalancheDurableWriterInput, opened: ReturnType<typeof deferred<CodevalancheAgentDurableWriter>>, forget: () => void): void {
  const launch = buildCodevalancheDesktopProcessLaunchPlan({ caller: "journal-writer", executable: process.execPath, args: [input.workerFile, "--durable-writer"] })
  if (!launch.ok) throw new CodevalancheDurableWriterError("durable_writer_launch_refused", "not_submitted")
  const source = input.env ?? getEnvironment()
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV ?? "production" }
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATH",
    CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV, CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH_ENV, "CODEVALANCHE_CONTAINED_FS_PROBE_EXE"]) {
    if (source[name] !== undefined) env[name] = source[name]
  }
  const child = spawnCodevalancheBackgroundProcess(launch.command, launch.args, {
    ...launch.spawnOptions,
    env,
    detached: false,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  const timeoutMs = input.timeoutMs ?? CODEVALANCHE_RUN_APPEND_LOCK_MAX_TIMEOUT_MS
  const queue: Entry[] = []
  let inFlight: Entry | null = null, pendingBytes = 0, nextId = 1
  let state: "opening" | "open" | "closing" | "failed" | "closed" = "opening"
  let failure: CodevalancheDurableWriterError | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let capacity = deferred<void>(), lastAccepted: Promise<unknown> = Promise.resolve()
  const closed = deferred<void>()
  let closeRequested = false, closeAcknowledged = false
  const clearTimer = () => { if (timer) clearTimeout(timer); timer = null }
  const wakeCapacity = () => { const previous = capacity; capacity = deferred<void>(); previous.resolve() }
  const fail = (code: string) => {
    if (state === "closed" || state === "failed") return
    state = "failed"
    clearTimer()
    failure = new CodevalancheDurableWriterError(code, "unknown")
    inFlight?.result.reject(failure)
    inFlight = null
    for (const item of queue.splice(0)) item.result.reject(new CodevalancheDurableWriterError(code, "not_submitted"))
    pendingBytes = 0
    capacity.reject(failure)
    opened.reject(failure)
    // Only this owned child is stopped. Pool ownership remains until close is observed.
    try { child.kill("SIGKILL") } catch { /* close/error confirms the outcome */ }
  }
  const post = (item: Entry) => {
    inFlight = item
    timer = setTimeout(() => fail("durable_writer_operation_timeout"), timeoutMs)
    timer.unref?.()
    try {
      child.send(JSON.parse(item.frame), error => { if (error) fail("durable_writer_send_failed") })
    } catch { fail("durable_writer_send_failed") }
  }
  const pump = () => {
    if (inFlight || state === "failed" || state === "closed" || state === "opening") return
    const item = queue.shift()
    if (item) post(item)
    else if (closeRequested && !closeAcknowledged) post({ id: nextId++, frame: JSON.stringify({ v: 1, id: nextId - 1, op: "close" }), bytes: 0, result: deferred<unknown>() })
  }
  const admit = <T>(command: WriterCommand): WriterAdmission<T> => {
    if (state !== "open") return { status: "refused", reason: "closed" }
    let frame: string
    try { frame = JSON.stringify({ v: 1, id: nextId, ...command }) } catch { return { status: "refused", reason: "invalid_input" } }
    const bytes = Buffer.byteLength(frame)
    if (bytes > CODEVALANCHE_DURABLE_WRITER_MAX_BYTES) return { status: "refused", reason: "event_too_large" }
    if (queue.length + Number(inFlight !== null) >= CODEVALANCHE_DURABLE_WRITER_MAX_EVENTS
      || pendingBytes + bytes > CODEVALANCHE_DURABLE_WRITER_MAX_BYTES) return { status: "backpressure", ready: capacity.promise }
    const result = deferred<unknown>()
    queue.push({ id: nextId++, frame, bytes, result })
    pendingBytes += bytes
    lastAccepted = result.promise
    pump()
    return { status: "admitted", committed: result.promise as Promise<T> }
  }
  const writer: CodevalancheAgentDurableWriter = {
    get processId() { return child.pid ?? 0 },
    tryAppend: value => isWriterEvent(value) ? admit({ op: "append", event: value }) : { status: "refused", reason: "invalid_input" },
    tryClaimWorkerLease: value => isWriterRunId(value.runId) && isWriterRuntimeIdentity(value.runtimeIdentity)
      ? admit({ op: "lease-claim", runId: value.runId, runtimeIdentity: { ownerId: value.runtimeIdentity.ownerId, runtimeInstanceId: value.runtimeIdentity.runtimeInstanceId } })
      : { status: "refused", reason: "invalid_input" },
    tryRefreshWorkerLease: expected => isCodevalancheAgentRunWorkerLeaseSnapshot(expected)
      ? admit({ op: "lease-refresh", expected }) : { status: "refused", reason: "invalid_input" },
    tryReleaseWorkerLease: expected => isCodevalancheAgentRunWorkerLeaseSnapshot(expected)
      ? admit({ op: "lease-release", expected }) : { status: "refused", reason: "invalid_input" },
    flush: () => failure ? Promise.reject(failure) : lastAccepted.then(() => undefined, () => { if (failure) throw failure }),
    close() {
      if (closeRequested || state === "closed" || state === "failed") return closed.promise
      closeRequested = true
      state = "closing"
      wakeCapacity()
      pump()
      return closed.promise
    },
    stats: () => ({ pendingEvents: queue.length + Number(inFlight !== null), pendingBytes,
      limitEvents: CODEVALANCHE_DURABLE_WRITER_MAX_EVENTS, limitBytes: CODEVALANCHE_DURABLE_WRITER_MAX_BYTES }),
  }
  child.on("message", value => {
    let bytes = 0
    try { bytes = Buffer.byteLength(JSON.stringify(value)) } catch { fail("durable_writer_reply_invalid"); return }
    if (bytes > CODEVALANCHE_DURABLE_WRITER_MAX_REPLY_BYTES || !isWriterRecord(value) || value.v !== 1 || !inFlight || value.id !== inFlight.id || typeof value.ok !== "boolean") {
      fail("durable_writer_reply_invalid"); return
    }
    const reply = value as WriterReply
    clearTimer()
    const item = inFlight
    inFlight = null
    if (!reply.ok) {
      const code = typeof reply.code === "string" ? reply.code : "durable_writer_reply_invalid"
      if (item.id === 0 || reply.outcome !== "not_submitted") { inFlight = item; fail(code); return }
      pendingBytes -= item.bytes
      item.result.reject(new CodevalancheDurableWriterError(code, "not_submitted"))
      // A known refusal did not commit; it does not poison other runs' writer.
    } else {
      const request = JSON.parse(item.frame) as Record<string, unknown>
      const result = reply.result
      const valid = isWriterRecord(result) && (request.op === "open"
        ? result.kind === "opened" && result.processId === child.pid
        : request.op === "close" ? result.kind === "closed"
          : request.op === "append" && isWriterRecord(request.event)
            ? result.kind === "committed" && result.runId === request.event.runId && result.seq === request.event.seq
              && typeof result.sha256 === "string" && /^[a-f0-9]{64}$/u.test(result.sha256)
            : request.op === "lease-claim" && isWriterRecord(request.runtimeIdentity)
              ? isCodevalancheAgentRunWorkerLeaseSnapshot(result) && result.runId === request.runId && result.ownerId === request.runtimeIdentity.ownerId
                && result.runtimeInstanceId === request.runtimeIdentity.runtimeInstanceId && result.processId === process.pid
                && typeof result.token === "string" && typeof result.processStartFingerprint === "string"
              : result.kind === "lease" && (result.status === "superseded" || result.status === "missing"
                || result.status === (request.op === "lease-refresh" ? "refreshed" : "released")))
      if (!valid) { inFlight = item; fail("durable_writer_reply_invalid"); return }
      pendingBytes -= item.bytes
      item.result.resolve(reply.result)
      if (item.id === 0) { state = "open"; opened.resolve(writer) }
      if (closeRequested && item.bytes === 0 && item.id !== 0) closeAcknowledged = true
    }
    wakeCapacity()
    pump()
  })
  child.on("error", () => fail("durable_writer_process_failed"))
  child.on("close", code => {
    clearTimer()
    forget()
    if (closeAcknowledged && code === 0 && !failure) { state = "closed"; closed.resolve() }
    else { fail("durable_writer_process_lost"); state = "closed"; closed.reject(failure ?? new CodevalancheDurableWriterError("durable_writer_process_lost", "unknown")) }
  })
  const result = deferred<unknown>()
  const frame = JSON.stringify({ v: 1, id: 0, op: "open", input: { rootDir: input.rootDir, createdAt: input.createdAt,
    leaseOwnerId: input.leaseOwnerId, ...(input.auditKeyPath ? { auditKeyPath: input.auditKeyPath } : {}), executionPid: process.pid } })
  if (Buffer.byteLength(frame) > 32 * 1024) { fail("durable_writer_input_invalid"); return }
  post({ id: 0, frame, bytes: 0, result })
}
