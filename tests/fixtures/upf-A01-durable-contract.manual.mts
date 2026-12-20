/** WP-DURABLE expected-correct contracts. Explicit fixture only until WP-HANDOFF/CVX-034 integration is frozen. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {isMainThread} from 'node:worker_threads'
import type {CodevalancheAgentEvent} from '../../lib/agent/codevalancheAgentPlatformKernel.ts'

test('CVX-009 saturation cannot move the full append drain onto the control thread',async t=>{
  const {createJsonlCodevalancheAgentEventStore,readCodevalancheAgentDurableEvents,verifyCodevalancheAgentDurableEventLogAudit}=await import('../../lib/agent/codevalancheAgentDurableEventLog.ts')
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'upf-a01-overload-'))
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}))
  const store=createJsonlCodevalancheAgentEventStore({rootDir,createdAt:'2026-10-15T05:00:00Z',leaseOwnerId:'fixture-writer'})
  const event=(seq:number,kind:string,payload:Record<string,unknown>)=>({v:1,runId:'run-overload',seq,ts:'2026-10-15T05:00:00Z',kind,payloadV:1,payload}) as CodevalancheAgentEvent
  store.append(event(1,'run.started',{actor:{id:'fixture',kind:'local_user'},workspace:{id:'workspace',rootRef:'local:C:/fixture'},permissionSnapshot:[]}))
  store.append(event(2,'tool.requested',{toolCallId:'tool',capabilityId:'external_agent.run',providerId:'external-agent',input:{prompt:'fixture'},cancelPolicy:'boundary_only'}))
  store.append(event(3,'tool.started',{toolCallId:'tool',capabilityId:'external_agent.run',providerId:'external-agent'}))
  let synchronousFlushes=0
  const original=fs.fsyncSync.bind(fs)
  const spy=t.mock.method(fs,'fsyncSync',(fd:number)=>{if(isMainThread)synchronousFlushes++;return original(fd)})
  for(let seq=4;seq<304;seq++)store.appendStreamed!(event(seq,'tool.stdout',{toolCallId:'tool',capabilityId:'external_agent.run',providerId:'external-agent',chunk:`line ${seq}\n`}))
  const burstFlushes=synchronousFlushes
  spy.mock.restore()
  await store.settleStreamedAppends?.()
  const events=readCodevalancheAgentDurableEvents(rootDir).events
  assert.equal(events.length,303,'all accepted events remain durable and in order')
  assert.deepEqual(events.map(value=>value.seq),Array.from({length:303},(_,i)=>i+1))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).state,'clean')
  assert.equal(burstFlushes,0,'backpressure must not synchronously drain a saturated queue on the control thread')
})
test('CVX-010 heartbeat publication performs no synchronous durable write on the control thread',async t=>{
  const io=await import('../../lib/codevalanche/workspace/workspaceAtomicWriteSync.ts')
  let counting=false,writesOnControlThread=0
  const boundary=t.mock.module('../../lib/codevalanche/workspace/workspaceAtomicWriteSync.ts',{namedExports:{...io,writeJsonFileAtomicSync:(...args:Parameters<typeof io.writeJsonFileAtomicSync>)=>{
    if(counting&&isMainThread)writesOnControlThread++
    return io.writeJsonFileAtomicSync(...args)
  }}})
  t.after(()=>boundary.restore())
  // CVX-009 can load the legacy module transitively. This fresh instance must
  // bind the mocked persistence boundary without changing its actual body.
  const moduleUrl=new URL('../../lib/agent/codevalancheAgentRunWorkerLease.ts',import.meta.url)
  moduleUrl.searchParams.set('upf-fixture','CVX-010')
  const {claimCodevalancheAgentRunWorkerLease}=await import(moduleUrl.href)
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'upf-a01-heartbeat-'))
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}))
  t.mock.timers.enable({apis:['setInterval']})
  const lease=claimCodevalancheAgentRunWorkerLease({rootDir,runId:'run-heartbeat',runtimeIdentity:{ownerId:'fixture-writer',runtimeInstanceId:'11111111-1111-4111-8111-111111111111'}})
  try{counting=true;t.mock.timers.tick(500);counting=false}finally{counting=false;lease.release()}
  assert.equal(writesOnControlThread,0,'a heartbeat must publish through the off-thread I/O owner, independently of TTL liveness')
})
