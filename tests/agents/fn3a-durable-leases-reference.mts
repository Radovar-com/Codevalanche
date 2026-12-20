/** Unchanged TS helpers acting on the same files as the native worker-lease tests. */
import '../_helpers/codevalancheTestSandboxIsolate.mts'
import fs from 'node:fs'
import { claimCodevalancheAgentRunWorkerLeaseForProcess as claim, refreshCodevalancheAgentRunWorkerLeaseIfOwned as refresh, releaseCodevalancheAgentRunWorkerLeaseIfOwned as release, isCodevalancheAgentRunWorkerLeaseSnapshot as valid, readCodevalancheAgentRunWorkerLeaseLiveness as liveness } from '../../lib/agent/codevalancheAgentRunWorkerLease.ts'
import { readCanonicalProcessStartFingerprint as fingerprint } from '../../lib/runtime/processStartIdentity.ts'
const input=JSON.parse(fs.readFileSync(0,'utf8'))
try{
 let result:any
 switch(input.action){
  case 'inspect':result={valid:valid(input.snapshot),liveness:liveness({rootDir:input.root,runId:input.runId,nowMs:Date.parse(input.now)}),fingerprint:fingerprint(process.ppid)};break
  case 'validate':result=input.snapshots.map(valid);break
  case 'claim':result=claim({rootDir:input.root,runId:input.runId,runtimeIdentity:{ownerId:'ts-owner',runtimeInstanceId:'ts-runtime'},processId:process.ppid,processStartFingerprint:fingerprint(process.ppid)});break
  case 'refresh':result=refresh({rootDir:input.root,expected:input.snapshot});break
  case 'release':result=release({rootDir:input.root,expected:input.snapshot});break
  default:throw new Error('unknown reference action')
 }
 console.log(JSON.stringify({ok:true,result}))
}catch(error){console.log(JSON.stringify({ok:false,error:error instanceof Error?error.message:String(error)}))}
