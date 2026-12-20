import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type { ComputerUseControlRequest, ComputerUseStopAck } from "../../lib/desktop/computerUseControlContracts.ts"
import type { CodevalancheDesktopComputerUseHostEvent, CodevalancheDesktopComputerUseHostPort } from "../../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"

let sequence = 0
function fixture() {
  const runId=`runtime-control-${++sequence}`,workspaceId=`workspace-${runId}`
  const session={id:`session-${runId}`,runId,turnId:"turn",startedAtMs:1,target:{id:"window",appId:"app",title:"fake",bounds:{x:0,y:0,width:20,height:20},scaleFactor:1,controlTier:"full" as const}}
  const controls:ComputerUseControlRequest[]=[],calls:unknown[]=[],admissions:unknown[]=[]
  let listener:((event:CodevalancheDesktopComputerUseHostEvent)=>void)|undefined
  let phase:"pending"|"complete"="pending",wrong=false
  const ack=(request:ComputerUseControlRequest):ComputerUseStopAck=>({
    hostEpoch:"fake-controller-boot",nativeAuthorityEpoch:3,controlSeq:request.controlSeq,scope:request.scope,
    authorityEpoch:request.authorityEpoch,reason:request.reason,acceptedAt:1,fenceInstalledAt:2,ownedInputCleanup:phase,
    completedEffects:[],unknownEffects:[],appliedState:phase==="complete"?"stopped":"unknown",
  })
  const host:CodevalancheDesktopComputerUseHostPort={
    async request(envelope,_signal,admission) {
      calls.push(envelope.request.type);admissions.push(admission)
      return {protocolVersion:version,requestId:envelope.requestId,response:envelope.request.type==="begin_session"?{type:"session_started",session}:{type:"apps",apps:[]}}
    },
    async control(request){controls.push(request);const result=ack(request);return wrong?{...result,authorityEpoch:request.authorityEpoch+1}:result},
    async stop(){},isRunning:()=>true,onEvent(callback){listener=callback;return()=>{listener=undefined}},
  }
  const runtime=createCodevalancheDesktopComputerUseRuntime({env:{},log(){},readSettingsEnabled:async()=>true,host})
  runtime.bindRunWorkspace(runId,workspaceId)
  const begin=()=>runtime.host.request({protocolVersion:version,requestId:`begin-${++sequence}`,runId,turnId:"turn",request:{type:"begin_session",appId:"app",windowId:"window",grantId:"grant"}})
  return {runtime,controls,calls,admissions,runId,workspaceId,session,begin,emit(event:CodevalancheDesktopComputerUseHostEvent){listener?.(event)},
    complete(request=controls.at(-1)!){phase="complete";listener?.({type:"host_stop_ack",ack:ack(request)})},
    wrongReceipt(){wrong=true},phaseComplete(){phase="complete"},ack}
}

test("CU-C02 runtime sends the independent fence and only the exact owned-cleanup receipt settles it",async()=>{
  const f=fixture();await f.begin();const stopped=await f.runtime.stopActiveSession()
  assert.equal(stopped.ok,false);assert.equal(f.controls.length,1);assert.deepEqual(f.calls,["begin_session"])
  assert.equal(f.runtime.readSnapshot().authority.appliedState,"unknown")
  f.complete();assert.equal(f.runtime.readSnapshot().activeSession,null);assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopped")
})
test("CU-C02 process close preserves uncertainty and a later matching supervisor receipt reconciles",async()=>{
  const f=fixture();await f.begin();await f.runtime.stopActiveSession()
  const epoch=f.runtime.readSnapshot().authority.authorityEpoch
  f.emit({type:"host_exited"});assert.equal(f.runtime.readSnapshot().authority.appliedState,"unknown")
  assert.equal(f.runtime.readSnapshot().authority.authorityEpoch,epoch,"close cannot invalidate an already-fenced cleanup receipt")
  f.complete();assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopped")
})
test("CU-C02 mismatched epoch is unknown and an old complete receipt cannot settle a newer Stop",async()=>{
  const f=fixture();await f.begin();f.wrongReceipt();await f.runtime.stopActiveSession()
  assert.equal(f.runtime.readSnapshot().authority.stopError,"computer_use_control_receipt_invalid")
  const old=f.controls[0];await f.runtime.stopActiveSession();f.complete(old)
  assert.equal(f.runtime.readSnapshot().authority.appliedState,"unknown")
  f.complete();assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopped")
})
test("CU-C02 a retired run carries its captured admission and cannot stop an unrelated live run",async()=>{
  const f=fixture();await f.begin();const admission=f.admissions[0]
  assert.deepEqual(admission,{runId:f.runId,workspaceId:f.workspaceId,generation:1})
  f.runtime.bindRunWorkspace("unrelated-run","unrelated-workspace")
  await f.runtime.endRun("unrelated-run");assert.equal(f.controls.length,0)
  await f.runtime.endRun(f.runId)
  assert.deepEqual(f.controls[0].scope,{kind:"run",...admission as object,sessionId:f.session.id})
})
test("CU-C02 new mutations stay refused while owned cleanup is unconfirmed",async()=>{
  const f=fixture();await f.begin();await f.runtime.stopActiveSession()
  f.runtime.bindRunWorkspace("replacement","replacement-workspace")
  const result=await f.runtime.host.request({protocolVersion:version,requestId:"replacement",runId:"replacement",turnId:"turn",request:{type:"launch_app",appId:"app"}})
  assert.equal(result.response.type,"error");assert.deepEqual(f.calls,["begin_session"])
})
test("CU-C02 a complete receipt avoids the blocked ordinary stop path",async()=>{
  const f=fixture();await f.begin();f.phaseComplete()
  const result=await f.runtime.stopActiveSession();assert.equal(result.ok,true)
  assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopped");assert.deepEqual(f.calls,["begin_session"])
})
test("CU-C02 the verified physical latch announces withdrawal before the ordinary worker responds",async()=>{
  const f=fixture();await f.begin()
  f.emit({type:"physical_escape",hostEpoch:"fake-controller-boot",nativeAuthorityEpoch:3})
  assert.equal(f.controls.length,1);assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopping")
  await Promise.resolve()
  assert.equal(f.runtime.readSnapshot().authority.appliedState,"unknown")
  f.complete();assert.equal(f.runtime.readSnapshot().authority.appliedState,"stopped")
})
test("V2-03 an actionable pending-cleanup admission error retains unknown",async()=>{
  const runtime=createCodevalancheDesktopComputerUseRuntime({env:{},log(){},readSettingsEnabled:async()=>true,
    host:{async request(envelope){return {protocolVersion:version,requestId:envelope.requestId,response:{type:"error",error:{code:"unavailable",message:"computer_use_owned_input_cleanup_unconfirmed: Release any held key or mouse button.",retryable:false}}}},async stop(){}}})
  runtime.bindRunWorkspace("retry-admission","workspace")
  const result=await runtime.host.request({protocolVersion:version,requestId:"retry",runId:"retry-admission",turnId:"turn",request:{type:"begin_session",appId:"app",windowId:"window",grantId:"grant"}})
  assert.equal(result.response.type,"error");assert.equal(runtime.readSnapshot().authority.appliedState,"unknown")
})
test("V2-03 a finalized old Escape event cannot retire the next positive admission",async()=>{
  const f=fixture();await f.begin();const oldId=f.session.id;f.phaseComplete();await f.runtime.stopActiveSession()
  f.runtime.bindRunWorkspace("next-run","next-workspace")
  f.session.id="next-session";f.session.runId="next-run"
  const pending=f.runtime.host.request({protocolVersion:version,requestId:"next",runId:"next-run",turnId:"turn",request:{type:"begin_session",appId:"app",windowId:"window",grantId:"grant"}})
  f.emit({type:"session_stopped",sessionId:oldId,reason:"escape_pressed"})
  assert.equal((await pending).response.type,"session_started")
  assert.equal(f.runtime.readSnapshot().activeSession?.runId,"next-run")
})
