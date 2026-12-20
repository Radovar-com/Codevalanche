import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { readCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { resolveAgentTurnSupervisorExecutable } from "./agentTurnSupervisorPackage.ts"

export type AgentTurnCustodyBinding = Readonly<{
  generation: string
  operationId: string
  runId: string
  requestSha256: string
}>
export type AgentTurnCustodyRef = Readonly<{
  turnId: string
  binding: AgentTurnCustodyBinding
  ticket: string
  kind: "native" | "guardian"
}>
export type AgentTurnCustodyProof = Readonly<{ turnId: string; proofToken: string }>
export type AgentTurnCustodyObservation = Readonly<{ closed: boolean; ownerDead: boolean; ownerPid?: number }>
const DIGEST = /^[a-f0-9]{64}$/u
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
// eslint-disable-next-line no-control-regex -- refuses control characters in recorded identities
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)

/** A custody reference is only an address for native evidence; it never asserts closure. */
export function readAgentTurnCustodyRef(value: unknown): AgentTurnCustodyRef | null {
  if (!object(value) || Object.keys(value).some(key => !["turnId", "binding", "ticket", "kind"].includes(key))
    || typeof value.turnId !== "string" || !DIGEST.test(value.turnId)
    || typeof value.ticket !== "string" || !UUID.test(value.ticket)
    || !["native", "guardian"].includes(String(value.kind)) || !object(value.binding)) return null
  const binding = value.binding
  if (Object.keys(binding).some(key => !["generation", "operationId", "runId", "requestSha256"].includes(key))
    || !identity(binding.generation) || !identity(binding.operationId) || !identity(binding.runId)
    || typeof binding.requestSha256 !== "string" || !DIGEST.test(binding.requestSha256)) return null
  return value as AgentTurnCustodyRef
}

/** Direct execution has its own immutable instance identity, never a fabricated native admission. */
export function createDirectAgentTurnCustody(logicalId: string, workspaceRoot: string): AgentTurnCustodyRef {
  const binding = {
    generation: randomUUID(), operationId: randomUUID(), runId: logicalId,
    requestSha256: createHash("sha256").update(JSON.stringify({ format: "codevalanche.agent-turn-guardian-binding/v1", logicalId, workspaceRoot })).digest("hex"),
  }
  const ticket = randomUUID()
  const turnId = createHash("sha256").update([logicalId, binding.generation, binding.operationId, binding.requestSha256, ticket].join("\0")).digest("hex")
  return { turnId, binding, ticket, kind: "guardian" }
}

export async function prepareNativeAgentTurnCustody(workspaceRoot: string, logicalId: string): Promise<AgentTurnCustodyRef | null> {
  const native = await import("./codevalancheDesktopNativeRunTransport.ts")
  if (!native.getActiveCodevalancheNativeProviderBinding()) return null
  const value = await native.prepareActiveCodevalancheTurnCustody({ workspaceRoot, turnId: logicalId })
  const reference = readAgentTurnCustodyRef(value)
  if (!reference) throw new Error("turn_native_custody_invalid")
  return reference
}

/** Querying a certificate must never stop a live owner's background work. */
export async function observeNativeAgentTurnCustody(workspaceRoot: string, reference: AgentTurnCustodyRef, env:Record<string,string|undefined>, sealCurrent = false): Promise<AgentTurnCustodyObservation> {
  const native = await import("./codevalancheDesktopNativeRunTransport.ts")
  try {
    const observed = await native.proveCodevalancheTurnCustody({ workspaceRoot, turnId: reference.turnId, binding: reference.binding, sealCurrent })
    if (object(observed) && observed.proofToken === reference.ticket && typeof observed.ownerDead === "boolean"
      && Number.isSafeInteger(observed.ownerPid) && Number(observed.ownerPid)>0) {
      return {closed:true,ownerDead:observed.ownerDead,ownerPid:Number(observed.ownerPid)}
    }
  } catch(error) {
    if(reference.kind === "native") throw error
  }
  if (reference.kind === "guardian") {
    const guardian = await import("./agentTurnGuardianCustody.ts")
    return guardian.observeAgentTurnGuardianCustody({workspaceRoot,custody:reference,env,sealCurrent})
  }
  return {closed:false,ownerDead:false}
}

/** Linux process birth is read before launch, so a reused PID cannot impersonate this owner. */
export async function currentAgentTurnOwnerBirth(env:Record<string,string|undefined>=process.env,platform:NodeJS.Platform=process.platform): Promise<string> {
  if (platform === "linux") {
    const stat=await readFile("/proc/self/stat","utf8")
    const start=stat.slice(stat.lastIndexOf(")")+1).trim().split(/\s+/u)[19]
    const boot=(await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim()
    if (!start || !/^\d+$/u.test(start) || !UUID.test(boot)) throw new Error("turn_owner_birth_unavailable")
    return `linux:${boot}:${start}`
  }
  const helper=await resolveAgentTurnSupervisorExecutable(env)
  if(helper)try {
    const stdout = await readCodevalancheBackgroundProcess(helper, ["--agent-turn-owner"], {
      env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 5000, maxBuffer: 4096,
    }, false)
    const receipt=JSON.parse(stdout) as Record<string,unknown>
    // eslint-disable-next-line no-control-regex -- refuses control characters in recorded identities
    if(receipt.pid===process.pid&&typeof receipt.birth==="string"&&/^(?:linux|darwin):[^\u0000-\u001f\u007f]{1,480}$/u.test(receipt.birth))return receipt.birth
  }catch { /* Unknown birth cannot authorize recovery before a real guardian arms. */ }
  return ""
}
