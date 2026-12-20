import { isTurnChangeList, isTurnPath, type AgentTurnChange } from "../contracts/workspace/agentTurnChanges.ts"
import { createHash } from "node:crypto"
import { createDirectAgentTurnCustody, currentAgentTurnOwnerBirth, prepareNativeAgentTurnCustody, observeNativeAgentTurnCustody, readAgentTurnCustodyRef, type AgentTurnCustodyRef, type AgentTurnCustodyProof } from "./agentTurnJournalCustody.ts"
export type { AgentTurnCustodyRef, AgentTurnCustodyBinding } from "./agentTurnJournalCustody.ts"
import path from "node:path"
import { getEnvironment } from "../config/environment.ts"
import { resolveCodevalancheKernelHostPath } from "./codevalancheKernelHostPath.ts"
import { CodevalancheKernelRequestError } from "./codevalancheNativeKernelClient.ts"
import { requestFromKernelHost } from "./codevalancheNativeKernelHostPool.ts"

type AgentTurnAction = "begin" | "handoff" | "rekey" | "markCustodyUncontrolled" | "prepareCustody" | "bindCustody" | "authorizeCustody" | "finish" | "abandon" | "undo" | "redo" | "list" | "preflight" | "recover" | "sweep"
type AgentTurnRecord = {
  id: string
  status: "active" | "complete" | "undone" | "interrupted" | "unavailable"
  createdAtMs: number
  updatedAtMs: number
  ownerPid?: number
  recoveryRequiresContainment?: boolean
  custodyRefs?: AgentTurnCustodyRef[]
  changes: AgentTurnChange[]
}
type AgentTurnRecovery = { interrupted: string[]; completed: string[]; active: string[]; blocked: string[] }
type AgentTurnSweep = { removedTurns: string[]; freedBytes: number; retainedBytes: number; retainedTurns: number }
type AgentTurnJournalResult = { custody?: AgentTurnCustodyRef; turn?: AgentTurnRecord; turns?: AgentTurnRecord[]; recovery?: AgentTurnRecovery; sweep?: AgentTurnSweep; sweepWarning?: { code: string } }
export class AgentTurnJournalError extends Error {
  readonly code: string
  readonly path?: string
  constructor(code: string, detail = code, conflictPath?: string) {
    super(detail)
    this.name = "AgentTurnJournalError"
    this.code = code
    this.path = conflictPath
  }
}

/** Run identity remains opaque; unsafe native path components get one stable digest. */
export function agentTurnJournalId(runId: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(runId)
    ? runId : createHash("sha256").update(runId).digest("hex")
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function readTurn(value: unknown): AgentTurnRecord {
  if (!object(value) || typeof value.id !== "string" || agentTurnJournalId(value.id) !== value.id
    || typeof value.status !== "string" || !["active", "complete", "undone", "interrupted", "unavailable"].includes(value.status)
    || !Number.isSafeInteger(value.createdAtMs) || !Number.isSafeInteger(value.updatedAtMs)
    || (value.ownerPid !== undefined && (!Number.isSafeInteger(value.ownerPid) || Number(value.ownerPid) < 1))
    || Number(value.createdAtMs) < 0 || Number(value.updatedAtMs) < 0 || !isTurnChangeList(value.changes)) {
    throw new AgentTurnJournalError("invalid_turn_receipt")
  }
  if (value.custodyRefs !== undefined && (!Array.isArray(value.custodyRefs) || value.custodyRefs.some(reference => !readAgentTurnCustodyRef(reference)))) {
    throw new AgentTurnJournalError("invalid_turn_custody_receipt")
  }
  return value as AgentTurnRecord
}
export function readAgentTurnJournalResult(frame: unknown, action: AgentTurnAction, id?: string): AgentTurnJournalResult {
  if (!object(frame) || frame.result !== "agentTurn" || frame.action !== action) throw new AgentTurnJournalError("invalid_turn_reply")
  if (action === "prepareCustody") {
    const custody = readAgentTurnCustodyRef(frame.payload)
    if (!custody) throw new AgentTurnJournalError("invalid_turn_custody_receipt")
    return { custody }
  }
  if (action === "list") {
    if (!Array.isArray(frame.payload)) throw new AgentTurnJournalError("invalid_turn_reply")
    return { turns: frame.payload.map(readTurn) }
  }
  if (action === "recover" || action === "preflight" || action === "sweep") {
    if (!object(frame.payload)) throw new AgentTurnJournalError("invalid_turn_reply")
    const payload = frame.payload
    const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string" && agentTurnJournalId(id) === id)
    const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
    if (action === "recover" || action === "preflight") {
      if (!ids(payload.interrupted) || !ids(payload.completed) || !ids(payload.active) || !ids(payload.blocked)) throw new AgentTurnJournalError("invalid_recovery_receipt")
      return { recovery: payload as AgentTurnRecovery }
    }
    if (!ids(payload.removedTurns) || !count(payload.freedBytes) || !count(payload.retainedBytes) || !count(payload.retainedTurns)) throw new AgentTurnJournalError("invalid_sweep_receipt")
    return { sweep: payload as AgentTurnSweep }
  }
  const turn = readTurn(frame.payload)
  if (id !== undefined && turn.id !== id) throw new AgentTurnJournalError("turn_identity_mismatch")
  return { turn }
}

/** Uses the installed native host and server-owned profile; workspace callers cannot select storage. */
export async function requestAgentTurnJournal(input: {
  workspaceRoot: string
  action: AgentTurnAction
  id?: string
  previousId?: string
  acquireCustody?: boolean
  custodyKind?: "native" | "guardian"
  custodyRefs?: readonly AgentTurnCustodyRef[]
  custodyProofs?: readonly AgentTurnCustodyProof[]
  recoveryRequiresContainment?: boolean
  env?: Record<string, string | undefined>
}): Promise<AgentTurnJournalResult> {
  const env = input.env ?? getEnvironment()
  const stateBase = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (!stateBase || !path.isAbsolute(stateBase)) throw new AgentTurnJournalError("turn_profile_unavailable")
  if (!path.isAbsolute(input.workspaceRoot)) throw new AgentTurnJournalError("turn_workspace_invalid")
  const executablePath = resolveCodevalancheKernelHostPath({ env: env as NodeJS.ProcessEnv })
  if (!executablePath) throw new AgentTurnJournalError("turn_native_host_unavailable")
  const id = input.id === undefined ? undefined : agentTurnJournalId(input.id)
  const previousId = input.previousId === undefined ? undefined : agentTurnJournalId(input.previousId)
  if ((input.action === "handoff" || input.action === "rekey") && (!id || !previousId || id === previousId)) throw new AgentTurnJournalError("turn_handoff_identity_invalid")
  try {
    const call = async (action: AgentTurnAction, deadOwnerPids: number[] = [], override: {id?: string; custodyRefs?: readonly AgentTurnCustodyRef[]; custodyProofs?: readonly AgentTurnCustodyProof[]} = {}): Promise<AgentTurnJournalResult> => {
      const frame = await requestFromKernelHost({
        executablePath, capabilities: ["workspace_write"], timeoutMs: 0,
        request: { type: "workspaceTurn", root: input.workspaceRoot, stateBase, action, turnId: override.id ?? id, previousId, ownerPid: process.pid, ownerBirth: await currentAgentTurnOwnerBirth(env), recoveryRequiresContainment: input.recoveryRequiresContainment ?? false, custodyRefs: override.custodyRefs ?? input.custodyRefs ?? [], custodyProofs: override.custodyProofs ?? input.custodyProofs ?? [], deadOwnerPids, nowMs: Date.now() },
      })
      return readAgentTurnJournalResult(frame, action, override.id ?? id)
    }
    const physicalDeadOwners=new Set<number>()
    const authorize = async (turn: AgentTurnRecord, strict: boolean): Promise<boolean> => {
      const references = turn.custodyRefs ?? []
      // A restart may occur after authorization but before replay. Re-observe
      // active owners' physical birth even when the durable guard is cleared.
      if (references.length === 0 || (!turn.recoveryRequiresContainment && turn.status !== "active")) return false
      try {
        for (const reference of references) {
          const observed = await observeNativeAgentTurnCustody(input.workspaceRoot, reference, env, strict && input.action === "finish")
          if(observed.ownerDead&&typeof observed.ownerPid==="number"&&observed.ownerPid===turn.ownerPid)physicalDeadOwners.add(observed.ownerPid)
          if (!observed.closed) throw new AgentTurnJournalError("turn_writer_still_active")
        }
        await call("authorizeCustody", [], {id:turn.id,custodyProofs:references.map(reference => ({turnId:reference.turnId,proofToken:reference.ticket}))})
        return true
      } catch (error) {
        if (strict) throw error
        return false
      }
    }
    // A plain "list" only reads: restoring an interrupted turn's files is the explicit "recover".
    if (["begin", "undo", "redo", "recover", "preflight", "finish"].includes(input.action)) {
      const existing = await call("list")
      let turns = existing.turns ?? []
      for (const turn of turns) {
        const selected = (input.action === "finish" || input.action === "undo" || input.action === "redo") && turn.id === id
        if (selected || ((turn.recoveryRequiresContainment || turn.status === "active") && turn.custodyRefs?.length)) await authorize(turn, selected)
      }
      if (input.action !== "finish") {
        const deadOwners = [...new Set([...physicalDeadOwners,...turns.filter(turn => turn.status === "active")
          .map(turn => turn.ownerPid).filter((pid): pid is number => typeof pid === "number" && ownerIsDead(pid))])]
        const recovered = await call(input.action === "preflight" ? "preflight" : "recover", deadOwners)
        if (input.action === "recover" || input.action === "preflight") return recovered
        turns = (await call("list")).turns ?? []
      }
      if (input.action === "begin" && input.acquireCustody && turns.some(turn => turn.status === "active" && turn.id !== id && !ownerIsDead(turn.ownerPid ?? 0))) {
        throw new AgentTurnJournalError("lock_busy", "another turn still owns this folder")
      }
    }
    let custodyRefs = input.custodyRefs
    if (input.acquireCustody && (input.action === "begin" || input.action === "handoff")) {
      if (!id) throw new AgentTurnJournalError("turn_identity_required")
      let reference = input.custodyKind === "guardian" ? null : await prepareNativeAgentTurnCustody(input.workspaceRoot,id)
      if (!reference) reference = (await call("prepareCustody", [], {custodyRefs:[createDirectAgentTurnCustody(id,input.workspaceRoot)]})).custody ?? null
      if (!reference) throw new AgentTurnJournalError("turn_custody_unavailable")
      custodyRefs = [...(custodyRefs ?? []),reference]
    }
    const result = await call(input.action, [], {custodyRefs})
    if (input.action === "finish") {
      try { result.sweep = (await call("sweep")).sweep }
      catch (error) { result.sweepWarning = { code: error instanceof CodevalancheKernelRequestError ? error.wire.code : "sweep_failed" } }
    }
    return result
  } catch (error) {
    if (error instanceof CodevalancheKernelRequestError) {
      const conflictPath = error.wire.path && isTurnPath(error.wire.path) ? error.wire.path : undefined
      throw new AgentTurnJournalError(error.wire.code, error.wire.detail, conflictPath)
    }
    throw error
  }
}

/** ESRCH is proof of absence; access-denied and platform uncertainty retain the snapshot. */
export function ownerIsDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" }
}

/** Append an adopted child's actual physical writer; never substitute the new run's empty launch scope. */
export async function bindAgentTurnJournalChild(input: {workspaceRoot:string;id:string;child:unknown;env?:Record<string,string|undefined>}):Promise<AgentTurnJournalResult> {
  const child = input.child as {agentTurnCustody?:unknown;nativeBinding?:{generation?:unknown;operationId?:unknown;runId?:unknown;requestSha256?:unknown;processIdentity?:unknown}} | null
  let reference=readAgentTurnCustodyRef(child?.agentTurnCustody)
  const binding=child?.nativeBinding
  if(reference && binding && typeof binding.generation==="string" && typeof binding.operationId==="string" && typeof binding.runId==="string" && typeof binding.requestSha256==="string" && typeof binding.processIdentity==="string") {
    const native=await import("./codevalancheDesktopNativeRunTransport.ts")
    if(native.getActiveCodevalancheNativeProviderBinding()) {
      const current=native.getActiveCodevalancheTurnCustodyRef() ?? await native.prepareActiveCodevalancheTurnCustody({workspaceRoot:input.workspaceRoot,turnId:agentTurnJournalId(input.id)})
      if(current)await requestAgentTurnJournal({workspaceRoot:input.workspaceRoot,id:input.id,action:"bindCustody",custodyRefs:[current],env:input.env})
      const attached=await native.attachActiveCodevalancheTurnCustody({workspaceRoot:input.workspaceRoot,turnId:agentTurnJournalId(input.id),writerBinding:binding as AgentTurnCustodyRef["binding"]&{processIdentity:string}})
      reference=readAgentTurnCustodyRef(attached) ?? reference
    }
  }
  if (reference) return requestAgentTurnJournal({workspaceRoot:input.workspaceRoot,id:input.id,action:"bindCustody",custodyRefs:[reference],env:input.env})
  const listed = await requestAgentTurnJournal({workspaceRoot:input.workspaceRoot,action:"list",env:input.env})
  return {turn:listed.turns?.find(turn => turn.id === agentTurnJournalId(input.id))}
}
