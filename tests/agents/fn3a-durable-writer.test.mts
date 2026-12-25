import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawn} from 'node:child_process'
import {nativeBinary} from './fn3a-live-support.mts'
import {createHash} from 'node:crypto'
import {createJsonlCodevalancheAgentEventStore,readCodevalancheAgentDurableEvents,verifyCodevalancheAgentDurableEventLogAudit} from '../../lib/agent/codevalancheAgentDurableEventLog.ts'
import {buildCodevalancheAgentDurableEventAuditEntry,buildCodevalancheAgentDurableEventLogHead,createCodevalancheAgentDurableEventLogRecordMac} from '../../lib/agent/codevalancheAgentDurableEventLogAudit.ts'
import {resolveCodevalancheAgentDurableEventLogPaths} from '../../lib/agent/codevalancheAgentDurableEventLog.ts'
import {createCodevalancheJournalSecretMasker} from '../../lib/agent/codevalancheAgentJournalSecretMask.ts'
import {createCodevalancheRunLeaseTakeoverGrant} from '../../lib/agent/codevalancheAgentRunLease.ts'
const now='2026-10-28T13:00:00.000Z', owner='test-owner'
const binary=nativeBinary(path.join(process.env.CARGO_TARGET_DIR!,'debug','examples'),'journal-probe')
const event=(seq:number,kind:string,payload:unknown={})=>({v:1,runId:'run_test',seq,ts:now,kind,payloadV:1,payload})
function rust(root:string,events:unknown[]=[],auditKeyPath?:string,overrides:Record<string,unknown>={}){return JSON.parse(execFileSync(binary,[],{input:JSON.stringify({root,events,now,owner,auditKeyPath,...overrides}),encoding:'utf8',stdio:['pipe','pipe','pipe']}))}
function temp(){return fs.mkdtempSync(path.join(os.tmpdir(),'fn3a-journal-'))}
function data(root:string){return fs.readFileSync(path.join(root,'events.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x))}
test('Rust journal is verified, read and continued by current TypeScript; exact audit and receipts',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  const events=[event(1,'run.started',{task:'unicode 😀\r\n'}),event(2,'run.checkpointed',{summary:'Hello 😀',numbers:{'12':12,'2':2,'z':1e-7,'n':1e21,'f':2.0,'zero':-0}})]
  const out=rust(root,events),paths=resolveCodevalancheAgentDurableEventLogPaths(root)
  assert.equal(out.anchor,paths.anchorPath)
  assert.deepEqual(readCodevalancheAgentDurableEvents(root).events,JSON.parse(JSON.stringify(events)))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
  const audits=fs.readFileSync(paths.auditPath,'utf8').trim().split('\n').map(x=>JSON.parse(x))
  for(let i=0;i<events.length;i++){
   assert.deepEqual(audits[i],buildCodevalancheAgentDurableEventAuditEntry({paths,manifest:out.manifest,event:events[i] as any,line:i+1,previousMac:i?audits[i-1].mac:null}))
   assert.equal(out.receipts[i].sha256,createHash('sha256').update(JSON.stringify(events[i])).digest('hex'))
  }
  assert.deepEqual(out.head,buildCodevalancheAgentDurableEventLogHead({paths,manifest:out.manifest,eventCount:events.length,lastMac:audits.at(-1).mac,eventsBytes:fs.statSync(paths.eventsPath).size,auditBytes:fs.statSync(paths.auditPath).size}))
  const store=createJsonlCodevalancheAgentEventStore({rootDir:root,createdAt:now,leaseOwnerId:owner,leaseNow:()=>now})
  const third=event(3,'run.finished');store.append(third as any)
  assert.deepEqual(readCodevalancheAgentDurableEvents(root).events,JSON.parse(JSON.stringify([...events,third])))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
  rust(root)
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Rust append continues a journal created by the unchanged TypeScript writer',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  const store=createJsonlCodevalancheAgentEventStore({rootDir:root,createdAt:now,leaseOwnerId:owner,leaseNow:()=>now})
  store.append(event(1,'run.started') as any)
  rust(root,[event(2,'run.finished')])
  assert.deepEqual(readCodevalancheAgentDurableEvents(root).events,[event(1,'run.started'),event(2,'run.finished')])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Rust masks persisted output exactly like the TypeScript writer, including idempotent diff records',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  rust(root)
  const secret=fs.readFileSync(path.join(root,'events.audit.key'),'utf8').trim(),mask=createCodevalancheJournalSecretMasker(secret)
  const texts=[
   'password=secret123 DB_PASSWORD=secret321 --passphrase=hidden789 pwd=/tmp',
   '"password": "secret123" \\"pwd\\": \\"hidden789\\"',
   'Bearer Abcd1234efgh5678 Bearer authentication',
   'sk-ant-abc123456789012345678901234 sk-abcdefghijklmnopqrstuvwxyz',
   'ghp_'+ 'a1'.repeat(20)+' github_pat_'+'a1'.repeat(25),
   'glpat-'+ 'x1'.repeat(13)+' xoxb-'+ 'x1'.repeat(12),
   'AIza'+'a1'.repeat(17)+'a AKIA'+'A1'.repeat(8),
   'eyJabcdefghijk.abcdefghijk.abcdefghijk',
   '-----BEGIN RSA PRIVATE KEY-----\n0123456789abcdef0123456789\n-----END RSA PRIVATE KEY-----',
   'password=$VARIABLE password=true password=…[masked·existing]',
   ['xai-'+'aB3x'.repeat(20),'gsk_'+'aB3x'.repeat(13),'hf_'+'aB3x'.repeat(9),'npm_'+'aB3x'.repeat(9),'ya29.'+'aB3x'.repeat(15),'GOCSPX-'+'aB3x'.repeat(7),'AIza'+'a1'.repeat(30)].join(' then ')+' and xai-short stays'
  ]
  const events=[event(1,'run.started'),...texts.map((chunk,i)=>event(i+2,'tool.stdout',{toolCallId:'test',chunk}))]
  events.push(event(events.length+1,'evidence.added',{kind:'diff',content:'password=secret123',line:'password=secret321'}))
  events.push(event(events.length+1,'evidence.added',{kind:'artifact',content:'safe exact bytes'}))
  for(const kind of ['native_event','native_tool_request','diagnostic','summary'])events.push(event(events.length+1,'evidence.added',{kind,content:'said password=secret123 then went on'}))
  rust(root,events)
  const expected=events.map(x=>mask.maskEvent(x as any))
  assert.deepEqual(data(root),expected)
  assert.ok(!fs.readFileSync(path.join(root,'events.jsonl'),'utf8').includes('secret123'))
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Rust recovery and the current reader agree before and after the anchor commit',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  const before=rust(root,[event(1,'run.started')]),paths=resolveCodevalancheAgentDurableEventLogPaths(root)
  const oldLease=JSON.parse(fs.readFileSync(path.join(root,'leases','run_test.lease.json'),'utf8'))
  const previous={events:fs.readFileSync(paths.eventsPath),audit:fs.readFileSync(paths.auditPath)}
  const after=rust(root,[event(2,'run.finished')]),next={events:fs.readFileSync(paths.eventsPath),audit:fs.readFileSync(paths.auditPath)}
  const leaseGrant={ownerId:owner,previousOwnerId:owner,acquiredAt:oldLease.acquiredAt,heartbeatAt:now,expiresAt:oldLease.expiresAt,previousHeartbeatAt:oldLease.heartbeatAt,previousExpiresAt:oldLease.expiresAt,reason:'renewed'}
  const payload={v:1,previousHead:before.head,nextHead:after.head,runId:'run_test',leaseGrant,previousLease:oldLease,releaseLeaseOnCommit:true}
  const tx={...payload,mac:createCodevalancheAgentDurableEventLogRecordMac({paths,manifest:before.manifest,domain:'codevalanche-agent-durable-event-transaction-v1',payload})}
  for(const committed of [false,true]){
   fs.writeFileSync(paths.eventsPath,next.events);fs.writeFileSync(paths.auditPath,next.audit)
   fs.writeFileSync(paths.headPath,JSON.stringify(committed?before.head:after.head))
   fs.writeFileSync(paths.anchorPath,JSON.stringify(committed?after.head:before.head))
   fs.writeFileSync(paths.transactionPath,JSON.stringify(tx))
   fs.writeFileSync(path.join(root,'leases','run_test.lease.json'),JSON.stringify(oldLease))
   rust(root)
   assert.equal(fs.existsSync(paths.transactionPath),false)
   assert.deepEqual(fs.readFileSync(paths.eventsPath),committed?next.events:previous.events)
   assert.deepEqual(fs.readFileSync(paths.auditPath),committed?next.audit:previous.audit)
   assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
   assert.deepEqual(readCodevalancheAgentDurableEvents(root).events,committed?[event(1,'run.started'),event(2,'run.finished')]:[event(1,'run.started')])
  }
  fs.mkdirSync(path.join(root,'leases'),{recursive:true})
  const foreignLease={...oldLease,ownerId:'a-new-owner'}
  fs.writeFileSync(path.join(root,'leases','run_test.lease.json'),JSON.stringify(foreignLease))
  fs.writeFileSync(paths.transactionPath,JSON.stringify(tx))
  assert.throws(()=>rust(root),'recovery must not erase a lease that changed owners')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'leases','run_test.lease.json'),'utf8')),foreignLease)
  fs.writeFileSync(paths.transactionPath,JSON.stringify({...tx,mac:'0'.repeat(64)}))
  assert.throws(()=>rust(root))
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('External audit keys preserve the existing manifest and reader format',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal'),key=path.join(tmp,'keys','audit.key')
 try{
  const out=rust(root,[event(1,'run.started'),event(2,'run.finished')],key)
  assert.equal(out.manifest.audit.keyStorage,'external_file');assert.equal(out.manifest.audit.keyPath,key)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
  rust(root)
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('A killed Rust writer leaves a recoverable identity fence',{timeout:30000},async()=>{
 const tmp=temp(),root=path.join(tmp,'journal');let child:ReturnType<typeof spawn>|undefined
 try{
  child=spawn(binary,[],{stdio:['pipe','pipe','pipe']})
  child.stdin!.end(JSON.stringify({root,events:[event(1,'run.started')],now,owner,hold:true}))
  await new Promise<void>((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('writer did not commit')),10000);child!.stdout!.once('data',()=>{clearTimeout(timeout);resolve()});child!.once('error',reject)})
  const closed=new Promise<void>(r=>child!.once('exit',()=>r()));child.kill('SIGKILL');await closed
  assert.equal(fs.existsSync(path.join(root,'durable.writer.lock')),true)
  rust(root,[event(2,'run.finished')])
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
 }finally{if(child?.exitCode===null)child.kill('SIGKILL');fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Secret masking expansion stays readable after a durable receipt',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  const sample=event(2,'evidence.added',{kind:'diff',content:'password=abc',padding:''})
  sample.payload.padding='x'.repeat(1024*1024-Buffer.byteLength(JSON.stringify(sample))-10)
  const events=[event(1,'run.started'),sample]
  assert.ok(Buffer.byteLength(JSON.stringify(events[1]))<1024*1024)
  rust(root,events)
  assert.ok(fs.statSync(path.join(root,'events.jsonl')).size>1024*1024)
  rust(root)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Expired leases require and accept the exact current TypeScript takeover grant',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal'),later='2026-10-28T13:01:00.000Z',newOwner='new-owner'
 try{
  rust(root,[event(1,'run.started')])
  const previousLease=JSON.parse(fs.readFileSync(path.join(root,'leases','run_test.lease.json'),'utf8'))
  const grant=createCodevalancheRunLeaseTakeoverGrant({previousLease,ownerId:newOwner,now:later})
  const takeover={...event(2,'lease.takeover',grant),ts:later}
  assert.throws(()=>rust(root,[event(2,'run.checkpointed')],undefined,{owner:newOwner,now:later}))
  rust(root,[takeover],undefined,{owner:newOwner,now:later})
  const store=createJsonlCodevalancheAgentEventStore({rootDir:root,createdAt:now,leaseOwnerId:newOwner,leaseNow:()=>later})
  store.append({...event(3,'run.finished'),ts:later} as any)
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(root).state,'clean')
  assert.deepEqual(readCodevalancheAgentDurableEvents(root).events[1],takeover)
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Repeated short secrets match the current masker without exhausting unrelated patterns',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  rust(root)
  const secret=fs.readFileSync(path.join(root,'events.audit.key'),'utf8').trim()
  const input=event(2,'tool.stdout',{toolCallId:'test',chunk:'password=abc '.repeat(40000)})
  rust(root,[event(1,'run.started'),input])
  assert.deepEqual(data(root)[1],createCodevalancheJournalSecretMasker(secret).maskEvent(input as any))
  rust(root)
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
test('Standalone writer preserves JavaScript fractional values and receipt hashes',{timeout:30000},()=>{
 const tmp=temp(),root=path.join(tmp,'journal')
 try{
  const input=event(1,'run.started',{measurements:Array.from({length:1000},(_,i)=>Math.sin(i+1)/1000)})
  const out=rust(root,[input])
  assert.equal(out.receipts[0].sha256,createHash('sha256').update(JSON.stringify(input)).digest('hex'))
  assert.deepEqual(data(root)[0],input)
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
})
