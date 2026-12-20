import { readCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { createExclusiveFile } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { resolveAgentTurnSupervisorExecutable } from "./agentTurnSupervisorPackage.ts"
import type { AgentTurnCustodyRef, AgentTurnCustodyObservation } from "./agentTurnJournalCustody.ts"

// The guardian's read side: where it lives, the private query file it reads, and the observation.
// It sits below both the journal custody and the direct process, so custody can ask the guardian
// without importing the process that launches it (that import closed a four-file loop).

type Environment=Record<string,string|undefined>

/** The same shipped native supervisor is used in development and in an installed app. */
export async function resolveAgentTurnGuardianExecutable(env:Environment,platform:NodeJS.Platform=process.platform):Promise<string|null> {
  return platform==="win32"?null:resolveAgentTurnSupervisorExecutable(env)
}
export function agentTurnProfile(env:Environment):string {
  const value=env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (!value||!path.isAbsolute(value)) throw new Error("turn_profile_unavailable")
  return value
}
export async function agentTurnPrivateQuery(env:Environment,body:unknown):Promise<string> {
  const directory=path.join(agentTurnProfile(env),"agent-turns","launches")
  await mkdir(/*turbopackIgnore: true*/directory,{recursive:true,mode:0o700})
  const file=path.join(directory,randomUUID()+".json")
  const bytes=JSON.stringify(body)
  if(Buffer.byteLength(bytes)>16*1024*1024) throw new Error("turn_guardian_launch_too_large")
  await createExclusiveFile(/*turbopackIgnore: true*/file,bytes,{mode:0o600})
  return file
}
/** Read-only observations never close a live owner's scope unless the producer explicitly seals it. */
export async function observeAgentTurnGuardianCustody(input:{workspaceRoot:string;custody:AgentTurnCustodyRef;env:Environment;sealCurrent?:boolean;attemptId?:string;processIdentity?:string}):Promise<AgentTurnCustodyObservation&{attemptClosed?:boolean}> {
  const executable=await resolveAgentTurnGuardianExecutable(input.env)
  if(!executable) return {closed:false,ownerDead:false}
  const query=await agentTurnPrivateQuery(input.env,{format:"codevalanche.agent-turn-guardian-observe/v1",workspaceRoot:input.workspaceRoot,stateBase:agentTurnProfile(input.env),custody:input.custody,
    ...(input.sealCurrent?{sealCurrent:true}:{}),...(input.attemptId?{attemptId:input.attemptId,processIdentity:input.processIdentity}:{})})
  try {
    const stdout = await readCodevalancheBackgroundProcess(executable, ["--agent-turn-observe", query], {
      env: input.env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 5000, maxBuffer: 65536,
    })
    const value=JSON.parse(stdout) as {ok?:unknown;ownerDead?:unknown;ownerPid?:unknown;proofToken?:unknown;attemptClosed?:unknown}
    if(value.ok!==true||typeof value.ownerDead!=="boolean"||(value.proofToken!==undefined&&value.proofToken!==input.custody.ticket)
      ||(value.attemptClosed!==undefined&&typeof value.attemptClosed!=="boolean")) throw new Error("turn_guardian_observation_invalid")
    return {closed:value.proofToken===input.custody.ticket,ownerDead:value.ownerDead,...(Number.isSafeInteger(value.ownerPid)&&Number(value.ownerPid)>0?{ownerPid:Number(value.ownerPid)}:{}),...(typeof value.attemptClosed==="boolean"?{attemptClosed:value.attemptClosed}:{})}
  } finally {await rm(/*turbopackIgnore: true*/query,{force:true})}
}
