import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { getCodevalancheDesktopBackendLifecycleClient } from "./codevalancheDesktopBackendLifecycleClient.ts"
import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"
import type { CodevalancheAgentNativeRunBinding } from "../agent/codevalancheAgentNativeSettlementContract.ts"

type Client = ReturnType<typeof getCodevalancheDesktopBackendLifecycleClient>
type Captured = Extract<ReturnType<Client["captureRequest"]>, { ok: true }>
const uncertain = (reply: Record<string, unknown>) => reply.error === "backend_lifecycle_response_unknown"
async function transmit(captured: Captured): Promise<Record<string, unknown>> {
  let reply = await captured.send()
  if (uncertain(reply)) reply = await captured.send() // same bytes, nonce, sequence
  return reply
}
function requireCaptured(value: ReturnType<Client["captureRequest"]>): Captured {
  if (!value.ok) throw new Error(value.error)
  return value
}

export type NativeProcessLaunch = {
  executablePath: string; args: readonly string[]; cwd: string
  env: Readonly<Record<string, string>>; signal?: AbortSignal
}

/** Process-private transport credentials, not an activity authority. Every
 * mutation/spawn is ratified against the existing native operation record. */
export class CodevalancheNativeRunTransport {
  readonly binding: CodevalancheAgentNativeRunBinding
  #nonce: string
  #sequence = 1
  #phase = "admitted"
  #mutationTail: Promise<void> = Promise.resolve()
  #pendingMutation: { key: string; captured: Captured } | null = null
  #providers = 0
  #pendingSpawns = 0
  #children = new Set<CodevalancheNativeProcessChannel>()
  #finishing = false
  #cancelled = false
  #onReleased: () => void
  /** F3: a settlement asked for while a process of this run still lives on, kept for that process's close. */
  #settleWhenClosed: { generation: string; operationId: string; [key: string]: unknown } | null = null

  constructor(binding: CodevalancheAgentNativeRunBinding, nonce: string, onReleased: () => void) {
    this.binding = Object.freeze({ ...binding }); this.#nonce = nonce; this.#onReleased = onReleased
  }
  matchesReservation(binding: CodevalancheAgentNativeRunBinding, nonce: string): boolean {
    return nonce === this.#nonce && Object.keys(binding).every(field =>
      binding[field as keyof typeof binding] === this.binding[field as keyof typeof binding])
  }
  async mutate(command: Record<string, unknown>): Promise<void> {
    const operation = this.#mutationTail.then(async () => {
      const key = JSON.stringify(command)
      if (this.#pendingMutation && this.#pendingMutation.key !== key) throw new Error("backend_operation_mutation_unknown")
      this.#pendingMutation ??= { key, captured: requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "operation", request: {
        protocolVersion: 1, generation: this.binding.generation, operationId: this.binding.operationId,
        sequence: this.#sequence, command: { ...command, permitNonce: this.#nonce },
      } })) }
      const reply = await transmit(this.#pendingMutation.captured)
      if (reply.ok !== true) throw new Error(String(reply.error || "backend_operation_mutation_unknown"))
      this.#sequence++; this.#pendingMutation = null; this.#phase = String(reply.phase)
    })
    this.#mutationTail = operation.catch(() => {})
    return operation
  }
  async withProvider<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#finishing || this.#cancelled || this.#providers !== 0) throw new Error("backend_provider_not_admitted")
    this.#providers++
    try {
      if (this.#phase === "admitted") await this.mutate({ method: "phase", phase: "executing" })
      if (this.#phase !== "executing" || this.#finishing || this.#cancelled) throw new Error("backend_provider_not_admitted")
      const validated = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({
        action: "validateExecution", protocolVersion: 1, generation: this.binding.generation,
        operationId: this.binding.operationId, permitNonce: this.#nonce,
        runId: this.binding.runId, requestSha256: this.binding.requestSha256,
      })))
      if (validated.ok !== true || this.#finishing || this.#cancelled) throw new Error(String(validated.error || "backend_provider_not_admitted"))
      traceCodevalancheRun(this.binding.runId, "provider.admitted", {}) // speed part E: the shell's two round trips are behind this line
      return await activeProvider.run(this, () => activeTurnCustody.run({ ref: null }, operation))
    } finally { this.#providers-- }
  }
  async prepareTurnCustody(input: { workspaceRoot: string; turnId: string; ownerPid?: number }): Promise<CodevalancheNativeTurnCustodyRef> {
    if (this.#providers !== 1 || this.#finishing || this.#cancelled) throw new Error("backend_provider_not_admitted")
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({
      action: "prepareTurnCustody", request: { generation:this.binding.generation,operationId:this.binding.operationId,runId:this.binding.runId,requestSha256:this.binding.requestSha256,permitNonce: this.#nonce,
        workspaceRoot: input.workspaceRoot, turnId: input.turnId, ownerPid: input.ownerPid ?? process.pid },
    })))
    if (reply.ok !== true) throw new Error(String(reply.error || "turn_custody_prepare_unknown"))
    const custody = readNativeTurnCustodyRef(reply.custody)
    if (!sameCustodyBinding(custody.binding, this.binding)) throw new Error("turn_custody_binding_mismatch")
    const context = activeTurnCustody.getStore()
    if (context) context.ref = custody
    return custody
  }
  async attachTurnCustody(input: { workspaceRoot: string; turnId: string; writerBinding: CodevalancheNativeTurnCustodyRef["binding"] & { processIdentity: string } }): Promise<CodevalancheNativeTurnCustodyRef> {
    const custody = activeTurnCustody.getStore()?.ref
    if (!custody) throw new Error("turn_custody_context_missing")
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({
      action: "attachTurnCustody", request: { generation:this.binding.generation,operationId:this.binding.operationId,runId:this.binding.runId,requestSha256:this.binding.requestSha256,permitNonce: this.#nonce, workspaceRoot: input.workspaceRoot,
        turnId: custody.turnId, writerBinding: input.writerBinding },
    })))
    if (reply.ok !== true) throw new Error(String(reply.error || "turn_custody_attach_unknown"))
    return readNativeTurnCustodyRef(reply.custody)
  }
  async requestTurnCustodyProof(input:{workspaceRoot:string;turnId:string;binding:CodevalancheNativeTurnCustodyRef["binding"]},generation:string):Promise<Record<string,unknown>> {
    return transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({action:"proveTurnCustody",generation,requestId:randomUUID(),...input,sealCurrent:true,permitNonce:this.#nonce})))
  }
  async spawn(launch: NativeProcessLaunch): Promise<CodevalancheNativeProcessChannel> {
    if (this.#providers !== 1 || this.#finishing || this.#cancelled || launch.signal?.aborted) throw new Error("backend_provider_not_admitted")
    this.#pendingSpawns++
    const cancel = () => { void this.cancel().catch(() => {}) }
    launch.signal?.addEventListener("abort", cancel, { once: true })
    try {
      const capturedCustody=activeTurnCustody.getStore()?.ref
      const pending = requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "spawnProcess", request: {
        generation: this.binding.generation, operationId: this.binding.operationId, permitNonce: this.#nonce,
        runId: this.binding.runId, requestSha256: this.binding.requestSha256, attemptId: randomUUID(),
        executable: launch.executablePath, args: [...launch.args], cwd: launch.cwd, env: { ...launch.env },
        ...(capturedCustody ? { agentTurnCustody: capturedCustody } : {}),
        ...(process.platform !== "win32" ? { agentTurnOwnerPid: process.pid } : {}),
      } }))
      const reply = await transmit(pending)
      if (reply.ok !== true || typeof reply.processIdentity !== "string" || !Number.isSafeInteger(reply.pid)) {
        throw new Error(String(reply.error || "backend_process_creation_unknown"))
      }
      const custody=reply.agentTurnCustody === undefined ? undefined : readNativeTurnCustodyRef(reply.agentTurnCustody)
      if(custody && (!capturedCustody || !sameCustodyBinding(custody.binding,this.binding) || custody.turnId!==capturedCustody.turnId || custody.ticket!==capturedCustody.ticket || custody.kind!==capturedCustody.kind)) throw new Error("turn_custody_binding_mismatch")
      const channel = new CodevalancheNativeProcessChannel(this.binding, this.#nonce, reply.processIdentity, Number(reply.pid), () => this.#childClosed(channel), reply.outputWaitMaxMs, custody)
      this.#children.add(channel)
      if (this.#cancelled || launch.signal?.aborted) await channel.stop(true)
      return channel
    } finally {
      launch.signal?.removeEventListener("abort", cancel)
      this.#pendingSpawns--
    }
  }
  async cancel(): Promise<void> {
    this.#cancelled = true
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "cancelProcess", request: {
      generation: this.binding.generation, targetGeneration: this.binding.generation, operationId: this.binding.operationId,
      permitNonce: this.#nonce, processIdentity: null, cancelOperation: true,
    } })))
    if (reply.ok !== true) throw new Error(String(reply.error || "backend_process_stop_unknown"))
  }
  #childClosed(channel: CodevalancheNativeProcessChannel): void {
    this.#children.delete(channel)
    const request = this.#settleWhenClosed
    if (this.#children.size || !request) return
    this.#settleWhenClosed = null
    void this.settle(request).catch(() => { /* the shell keeps the operation; a later recovery settles it */ })
  }
  async settle(request: { generation: string; operationId: string; [key: string]: unknown }): Promise<void> {
    if (this.#phase === "released") return
    if (this.#providers || this.#pendingSpawns) throw new Error("backend_provider_work_pending")
    if (this.#children.size) {
      // F3 (live #14): the run is over, but its Claude process was kept for the
      // background work it still runs (a preview server) and a later run of the
      // conversation writes into it. The operation settles when that process
      // closes; nothing new can be spawned under it in the meantime.
      this.#finishing = true
      this.#settleWhenClosed = request
      // #81: the settlement goes now, and the shell parks the operation (idle,
      // settled) instead of keeping it Executing until that close. A shell that
      // cannot park refuses, and the close settles it, as before.
      await (this.#parking ??= this.#park(request).catch(() => {}))
      return
    }
    this.#finishing = true // closes deferred-spawn gate before any await
    await this.#parking
    if (this.#phase === "released") return
    if (this.#phase === "executing") await this.mutate({ method: "phase", phase: "persisting" })
    if (this.#phase === "persisting" || this.#phase === "admitted") await this.mutate({ method: "phase", phase: "releasing" })
    if (this.#phase !== "releasing" && this.#phase !== "parked") throw new Error("backend_operation_settlement_required")
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "settleCurrent", request })))
    if (reply.ok !== true) throw new Error(String(reply.error || "backend_operation_settlement_unknown"))
    if (reply.phase === "parked") { this.#phase = "parked"; throw new Error("backend_operation_settlement_pending") }
    this.#phase = "released"
    this.#onReleased()
  }
  /** #81: a parked operation, or the settlement's promise of one; null until a run with a kept process settles. */
  #parking: Promise<void> | null = null
  async #park(request: { generation: string; operationId: string; [key: string]: unknown }): Promise<void> {
    if (this.#phase === "executing") await this.mutate({ method: "phase", phase: "persisting" })
    if (this.#phase === "persisting" || this.#phase === "admitted") await this.mutate({ method: "phase", phase: "releasing" })
    if (this.#phase !== "releasing") return
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "settleCurrent", request })))
    if (reply.ok !== true) return
    if (reply.phase === "parked") { this.#phase = "parked"; return }
    // The process closed in between: the shell released the operation outright.
    this.#phase = "released"; this.#settleWhenClosed = null
    this.#onReleased()
  }
}

/**
 * THE SHELL'S OUTPUT LANE (E2/F04, owner decision 9 Oct 2026: less polling).
 *
 * A shell that has it says so in its spawn answer (`outputWaitMaxMs`, at most
 * 250). That channel's polls then travel on a lane of their own (`lane:
 * "output"`, with a sequence and a retained answer of their own) and may ask
 * the shell to wait for the first chunk (`waitMs`). Writes and the input close
 * keep the shared lane, so a poll the shell holds never holds back stdin: a
 * JSON-RPC request, an ACP message or an approval's answer. A shell without
 * the lane never sees `lane` or `waitMs`, and every request is byte for byte
 * what it was. One unknown answer on either lane still ends both.
 */
const NATIVE_OUTPUT_WAIT_LIMIT_MS = 250
function advertisedOutputWaitMs(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, NATIVE_OUTPUT_WAIT_LIMIT_MS) : 0
}

class CodevalancheNativeProcessChannel {
  readonly nativeBinding: Readonly<{ generation: string; operationId: string; runId: string; requestSha256: string; processIdentity: string }>
  readonly agentTurnCustody?: CodevalancheNativeTurnCustodyRef
  readonly identity: string
  readonly pid: number
  /** The longest wait the shell grants an output poll; 0 when it has no output lane. */
  readonly outputWaitMaxMs: number
  #binding: CodevalancheAgentNativeRunBinding
  #nonce: string
  #sequence = 0
  #tail: Promise<void> = Promise.resolve()
  #outputSequence = 0
  #outputTail: Promise<void> = Promise.resolve()
  #uncertain = false
  #observedEmpty = false
  #onClosed: () => void
  constructor(binding: CodevalancheAgentNativeRunBinding, nonce: string, identity: string, pid: number, onClosed: () => void, outputWaitMaxMs?: unknown, agentTurnCustody?: CodevalancheNativeTurnCustodyRef) {
    this.#binding = binding; this.#nonce = nonce; this.identity = identity; this.pid = pid; this.#onClosed = onClosed
    this.outputWaitMaxMs = advertisedOutputWaitMs(outputWaitMaxMs)
    this.nativeBinding = Object.freeze({ generation: binding.generation, operationId: binding.operationId, runId: binding.runId, requestSha256: binding.requestSha256, processIdentity: identity })
    this.agentTurnCustody = agentTurnCustody
  }
  /** Shared lane: writes, the input close, and every poll of a shell without an output lane. */
  io(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#send(false, command)
  }
  /** One output poll: on the output lane, asking the shell to wait up to `waitMs` (clamped to its grant), or the shared-lane poll it always was. */
  pollOutput(waitMs: number): Promise<Record<string, unknown>> {
    if (this.outputWaitMaxMs <= 0) return this.io({ kind: "poll" })
    return this.#send(true, { kind: "poll", waitMs: Math.max(0, Math.min(Math.trunc(waitMs) || 0, this.outputWaitMaxMs)) })
  }
  #send(output: boolean, command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const operation = (output ? this.#outputTail : this.#tail).then(async () => {
      if (this.#uncertain) throw new Error("backend_process_io_unknown")
      const request = {
        generation: this.#binding.generation, operationId: this.#binding.operationId, permitNonce: this.#nonce,
        processIdentity: this.identity, sequence: output ? this.#outputSequence : this.#sequence, command,
      }
      const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({
        action: "processIo", request: output ? { ...request, lane: "output" } : request,
      })))
      if (uncertain(reply)) {
        // Lot F — F1 (Q104): the shell answered that it stopped serving this run's processes.
        if (reply.lifecycleStopped === true) recordCodevalancheNativeRunHostShutdown(this.#binding.runId)
        this.#uncertain = true; throw new Error("backend_process_io_unknown")
      }
      if (output) this.#outputSequence++
      else this.#sequence++
      if (reply.contained === true && reply.outputComplete === true) this.#observedEmpty = true
      return reply
    })
    const settled = operation.then(() => {}, () => {})
    if (output) this.#outputTail = settled
    else this.#tail = settled
    return operation
  }
  async stop(cancelOperation = false): Promise<boolean> {
    const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({ action: "cancelProcess", request: {
      generation: this.#binding.generation, targetGeneration: this.#binding.generation, operationId: this.#binding.operationId,
      permitNonce: this.#nonce, processIdentity: this.identity, cancelOperation,
    } })))
    return reply.ok === true && reply.contained === true
  }
  acknowledgeClosed(): void {
    if (!this.#observedEmpty) throw new Error("backend_process_empty_unconfirmed")
    this.#onClosed()
  }
}

/**
 * Lot F — F1 (Q104): THE RUNS WHOSE PROCESSES THE SHELL STOPPED SERVING.
 *
 * Closing the Studio (and logging off, and an update's quiesce) stops the
 * shell's backend lifecycle authority before the sidecar goes: the shell ends
 * the runs' native harness children, and a run's next process I/O is answered
 * 503 `backend_lifecycle_not_ready`, unsigned (see `isShellStoppedServingAnswer`
 * in the lifecycle client). Measured by lane J1 on 0.2.7823: the child was gone
 * 75 ms after the close, the sidecar 0.8 s later -- time enough for the harness
 * adapter to report its lost child as its own failure and for the run to be
 * written `run.failed`, blaming the CLI.
 *
 * Recorded per run when a process channel's answer was lost THAT way -- only
 * that answer, twice (the transport's own retry): a timeout or a reset while
 * the shell still serves is not a shutdown, and records nothing. The run owner
 * reads it (`readRunHostShutdown`) to write the turn the way a kill's next
 * start does: interrupted, with Continue / Verify / Repeat. Bounded; run ids
 * are never reused, so an old entry cannot be mistaken for another run's.
 */
type CodevalancheNativeRunHostShutdown = { readonly reason: "backend_lifecycle_not_ready"; readonly atMs: number }
const HOST_SHUTDOWN = Symbol.for("codevalanche.desktop.nativeRunHostShutdown.v1")
const HOST_SHUTDOWN_LIMIT = 64
const hostShutdownCells = globalThis as typeof globalThis & { [HOST_SHUTDOWN]?: Map<string, CodevalancheNativeRunHostShutdown> }
function recordCodevalancheNativeRunHostShutdown(runId: string): void {
  const safeRunId = runId.trim()
  if (!safeRunId) return
  const records = hostShutdownCells[HOST_SHUTDOWN] ??= new Map()
  if (records.has(safeRunId)) return
  records.set(safeRunId, Object.freeze({ reason: "backend_lifecycle_not_ready", atMs: Date.now() }))
  while (records.size > HOST_SHUTDOWN_LIMIT) {
    const oldest = records.keys().next().value
    if (oldest === undefined) break
    records.delete(oldest)
  }
}

const CONTEXT = Symbol.for("codevalanche.desktop.nativeProviderContext.v1")
const contextCells = globalThis as typeof globalThis & { [CONTEXT]?: AsyncLocalStorage<CodevalancheNativeRunTransport> }
const activeProvider = contextCells[CONTEXT] ??= new AsyncLocalStorage<CodevalancheNativeRunTransport>()
export function getActiveCodevalancheNativeProviderBinding(): CodevalancheAgentNativeRunBinding | undefined {
  return activeProvider.getStore()?.binding
}
const CELL = Symbol.for("codevalanche.desktop.nativeRunTransportCredentials.v1")
const cells = globalThis as typeof globalThis & { [CELL]?: Map<string, CodevalancheNativeRunTransport> }
const key = (binding: CodevalancheAgentNativeRunBinding) => JSON.stringify([binding.generation, binding.operationId])
export function retainCodevalancheNativeRunTransport(binding: CodevalancheAgentNativeRunBinding, nonce: string): CodevalancheNativeRunTransport {
  const map = cells[CELL] ??= new Map()
  const existing = map.get(key(binding))
  if (existing) {
    if (!existing.matchesReservation(binding, nonce)) throw new Error("backend_operation_transport_conflict")
    return existing
  }
  if (map.size >= 1024) throw new Error("backend_operation_transport_capacity")
  const transportKey = key(binding)
  let transport!: CodevalancheNativeRunTransport
  transport = new CodevalancheNativeRunTransport(binding, nonce, () => {
    if (map.get(transportKey) === transport) map.delete(transportKey)
  })
  map.set(transportKey, transport); return transport
}
export function getCodevalancheNativeRunTransport(binding: CodevalancheAgentNativeRunBinding): CodevalancheNativeRunTransport {
  const transport = cells[CELL]?.get(key(binding))
  if (!transport || Object.keys(binding).some(key => binding[key as keyof typeof binding] !== transport.binding[key as keyof typeof binding])) {
    throw new Error("backend_operation_recovery_only")
  }
  return transport
}
export async function settleCodevalancheNativeRunTransport(
  binding: CodevalancheAgentNativeRunBinding,
  request: { generation: string; operationId: string; [key: string]: unknown },
): Promise<void> {
  if (request.generation !== binding.generation || request.operationId !== binding.operationId) {
    throw new Error("backend_operation_recovery_only")
  }
  const transport = cells[CELL]?.get(key(binding))
  if (transport) {
    if (Object.keys(binding).some(field => binding[field as keyof typeof binding] !== transport.binding[field as keyof typeof binding])) {
      throw new Error("backend_operation_recovery_only")
    }
    await transport.settle(request)
    return
  }
  const reply = await transmit(requireCaptured(getCodevalancheDesktopBackendLifecycleClient().captureRequest({
    action: "settleCurrent", request,
  })))
  if (reply.ok !== true || reply.phase !== "released") {
    throw new Error(String(reply.error || "backend_operation_settlement_unknown"))
  }
}
export function createCodevalancheNativeProviderProcess(launch: NativeProcessLaunch): Promise<CodevalancheNativeProcessChannel> {
  const transport = activeProvider.getStore()
  if (!transport) throw new Error("backend_provider_context_required")
  return transport.spawn(launch)
}

export type CodevalancheNativeTurnCustodyRef = {turnId:string;binding:{generation:string;operationId:string;runId:string;requestSha256:string};ticket:string;kind:"native"|"guardian"}
const activeTurnCustody = new AsyncLocalStorage<{ref: CodevalancheNativeTurnCustodyRef | null}>()
function sameCustodyBinding(left: CodevalancheNativeTurnCustodyRef["binding"], right: CodevalancheNativeTurnCustodyRef["binding"]): boolean {
  return left.generation === right.generation && left.operationId === right.operationId && left.runId === right.runId && left.requestSha256 === right.requestSha256
}
function readNativeTurnCustodyRef(value: unknown): CodevalancheNativeTurnCustodyRef {
  const r=value as CodevalancheNativeTurnCustodyRef | undefined
  if (!r || typeof r.turnId!=="string" || !/^[a-f0-9]{64}$/.test(r.turnId)
    || typeof r.ticket!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(r.ticket) || !["native","guardian"].includes(r.kind)
    || !r.binding || ![r.binding.generation,r.binding.operationId,r.binding.runId].every(x=>typeof x==="string" && x.length>0)
    || !/^[a-f0-9]{64}$/.test(r.binding.requestSha256)) throw new Error("turn_custody_receipt_invalid")
  return Object.freeze({...r,binding:Object.freeze({...r.binding})})
}
/** Preparation happens on the private authenticated native lane before a child can run. */
export function getActiveCodevalancheTurnCustodyRef():CodevalancheNativeTurnCustodyRef|undefined { return activeTurnCustody.getStore()?.ref ?? undefined }
export async function prepareActiveCodevalancheTurnCustody(input:{workspaceRoot:string;turnId:string;ownerPid?:number}):Promise<CodevalancheNativeTurnCustodyRef|null>{
  return activeProvider.getStore()?.prepareTurnCustody(input) ?? null
}
/** Explicit persisted binding is used even when a parked child emits close in an older async context. */
export async function proveCodevalancheTurnCustody(input:{workspaceRoot:string;turnId:string;binding:CodevalancheNativeTurnCustodyRef["binding"];sealCurrent?:boolean}):Promise<{proofToken:string;ownerDead:boolean;ownerPid:number}|null>{
  const client=getCodevalancheDesktopBackendLifecycleClient();const generation=client.status().generation
  if (!generation) return null
  const retained=cells[CELL]?.get(JSON.stringify([input.binding.generation,input.binding.operationId]))
  const proofInput={workspaceRoot:input.workspaceRoot,turnId:input.turnId,binding:input.binding}
  const reply=input.sealCurrent&&retained?await retained.requestTurnCustodyProof(proofInput,generation):await transmit(requireCaptured(client.captureRequest({action:"proveTurnCustody",generation,requestId:randomUUID(),...proofInput})))
  if (reply.ok!==true) throw new Error(String(reply.error||"turn_custody_proof_unknown"))
  const p=reply.proof as Record<string,unknown>|undefined
  const canonicalRoot=await realpath(/*turbopackIgnore: true*/ input.workspaceRoot).catch(()=>input.workspaceRoot)
  const normalizeRoot=(v:string)=>process.platform==="win32"?path.win32.normalize(v.replace(/^\\\\\?\\/,"" )).toLowerCase():v
  if (!p || p.format!=="codevalanche.agent-turn-closure/v1" || p.turnId!==input.turnId || typeof p.workspaceRoot!=="string" || normalizeRoot(p.workspaceRoot)!==normalizeRoot(canonicalRoot)
    || !p.binding || !sameCustodyBinding(p.binding as CodevalancheNativeTurnCustodyRef["binding"],input.binding)
    || typeof p.proofToken!=="string" || p.proofToken!==p.ticket || typeof reply.ownerDead!=="boolean" || !Number.isSafeInteger(reply.ownerPid) || Number(reply.ownerPid)<=0) throw new Error("turn_custody_proof_invalid")
  return {proofToken:p.proofToken,ownerDead:reply.ownerDead,ownerPid:Number(reply.ownerPid)}
}
export async function attachActiveCodevalancheTurnCustody(input:{workspaceRoot:string;turnId:string;writerBinding:CodevalancheNativeTurnCustodyRef["binding"]&{processIdentity:string}}):Promise<CodevalancheNativeTurnCustodyRef|null>{
  return activeProvider.getStore()?.attachTurnCustody(input) ?? null
}
