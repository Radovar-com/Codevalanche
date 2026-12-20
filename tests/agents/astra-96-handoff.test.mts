import assert from 'node:assert/strict'
import test from 'node:test'
const core = await import('../../app/studio/_components/agentHandoff.ts').catch(() => null)
function api() { assert.ok(core, 'explicit agent handoff is missing'); return core }
const entry = (kind: string, body: string, changedPaths: string[] = [], status = 'neutral') => ({ kind, body, changedPaths, status })
test('summary retains every touched path even outside recent message excerpts', () => {
 const entries = [entry('user', 'Build checkout'), entry('agent', 'Initial work', ['src/old.ts', 'src/deleted.ts'])]
 for (let i = 0; i < 100; i++) entries.push(entry('agent', `Update ${i}`, [`src/${i}.ts`]))
 entries.push(entry('agent', 'Type error in checkout', ['src/old.ts'], 'blocked'))
 const summary = api().buildAgentHandoffSummary(entries, key => key)
 for (const file of ['src/old.ts','src/deleted.ts',...Array.from({length:100},(_,i)=>`src/${i}.ts`)]) assert.ok(summary.includes(file),file)
 assert.ok(summary.includes('Build checkout')); assert.ok(summary.includes('Type error in checkout'))
 assert.ok(summary.includes('Update 99')); assert.equal(summary.match(/src\/old.ts/g)?.length, 1)
})
test('handoff keeps requests in order including middle corrections, without repeating the last reply as remaining work', () => {
 for (const count of [7,20,300]) {
  const requests = Array.from({length:count}, (_, index) => 'Requirement [' + index + ']')
  const entries = requests.flatMap((body,i) => [entry('user',body), entry('agent','Update [' + i + ']', ['src/' + i + '.ts'])])
  const summary = api().buildAgentHandoffSummary(entries,key=>key)
  assert.ok(summary.includes(requests.join('\n\n')))
  assert.ok(!summary.includes('studio.handoff.partialRequests'))
  assert.equal(summary.split('Update [' + (count - 1) + ']').length,2)
  assert.ok(summary.includes('src/1.ts'))
 }
})
test('handoff uses the existing total space for requests, warns on overflow and keeps both ends of the discussion', () => {
 const primary = 'a'.repeat(2399)+'💻'+'b'.repeat(1500)+' end'
 const full = api().buildAgentHandoffSummary([entry('user',primary)], key=>key)
 assert.ok(full.includes(primary))
 const entries = [entry('user',primary),...Array.from({length:80}, (_,i)=>entry('user',String(i)+'x'.repeat(900))),entry('user','Final instruction')]
 const summary = api().buildAgentHandoffSummary(entries,key=>key)
 assert.ok(summary.includes('studio.handoff.partialRequests'))
 assert.ok(summary.includes('a'.repeat(2399)))
 assert.ok(summary.includes('Final instruction'))
 assert.ok(summary.length < 12500)
 assert.ok(summary.isWellFormed())
})
test('unknown progress stays unknown and unsafe absolute paths are excluded', () => {
 const summary = api().buildAgentHandoffSummary([entry('user', 'Fix it', ['/secret.txt','C:\\secret.txt','../outside.txt','src/ok.ts'])], key=>key)
 assert.ok(summary.includes('studio.handoff.noUpdate')); assert.ok(summary.includes('studio.handoff.reviewRemaining'))
 assert.ok(summary.includes('src/ok.ts')); assert.ok(!summary.includes('secret.txt')); assert.ok(!summary.includes('outside.txt'))
})
const model = (harnessId: string, ready = true) => ({id:`${harnessId}:model`,label:harnessId,providerStatus:ready?'ready':'not_signed_in',modelChoice:{harnessId},harnessAvailability:[{harnessId,executable:ready,reason:ready?null:'absent'}]}) as any
 test('only authenticated installed alternatives are offered, from any agent to any agent (f22)', () => {
 const options=[model('codex'),model('claude-code'),model('claude-code',false),model('opencode'),model('antigravity',false),{...model('claude-code'),storedOnly:true}]
 assert.deepEqual(api().listAgentHandoffTargets(options,model('codex')).map(x=>x.label),['claude-code','opencode'])
 assert.deepEqual(api().listAgentHandoffTargets(options,model('opencode')).map(x=>x.label),['codex','claude-code'])
 assert.deepEqual(api().listAgentHandoffTargets(options,{...model('codex'),modelChoice:{}}),[])
 assert.deepEqual(api().listAgentHandoffTargets([model('codex'),model('claude-code',false)],model('codex')),[])
})
test('prepare waits for confirmed stop before reading final history; confirmation starts once with edited text', async () => {
 let busy=true, stopped=false, scope=true; const events:string[]=[]; const launches:any[]=[]
 const controller=api().createAgentHandoffController({isCurrent:()=>scope,isBusy:()=>busy,hasUnsaved:()=>false,
  stop:async()=>{events.push('stop')},wait:async()=>{busy=false;stopped=true},
  readSource:async()=>{assert.equal(stopped,true);events.push('history');return {entries:[entry('user','Task')],executionContext:null}},
  start:async value=>{launches.push(value);return true}})
 const target=model('claude-code'); const prepared=await controller.prepare(target)
 assert.deepEqual(events,['stop','history']); assert.ok(prepared)
 assert.equal(await controller.confirm(prepared!,'edited summary'),true)
 assert.equal(await controller.confirm(prepared!,'second click'),false)
 assert.equal(launches.length,1);assert.equal(launches[0].summary,'edited summary')
 scope=false
})
test('unconfirmed stop, dirty files and navigation never launch a successor', async () => {
 for (const failure of ['stop','dirty','scope']) {
 let scope=true;let launches=0;let reads=0
 const controller=api().createAgentHandoffController({isCurrent:()=>scope,isBusy:()=>failure==='stop',hasUnsaved:()=>failure==='dirty',
 stop:async()=>{if(failure==='scope')scope=false},wait:async()=>{},stopAttempts:2,
 readSource:async()=>{reads++;scope=failure!=='scope';return {entries:[],executionContext:null}},start:async()=>{launches++;return true}})
 await assert.rejects(controller.prepare(model('claude-code')))
 assert.equal(launches,0);if(failure!=='scope')assert.equal(reads,0)
 }
})
test('two consecutive handoffs retain the conversation execution context and both edited summaries', async () => {
 const entries=[entry('user','Original task')];const launches:any[]=[]
 const executionContext={additionalFolderPaths:[],environment:{kind:'existing-worktree',path:'/checkout/task'}}
 const controller=api().createAgentHandoffController({isCurrent:()=>true,isBusy:()=>false,hasUnsaved:()=>false,stop:async()=>{},wait:async()=>{},
 readSource:async()=>({entries:[...entries],executionContext}),start:async value=>{launches.push(value);entries.push(entry('user',value.summary));return true}})
 for (const [target,summary] of [[model('claude-code'),'First edited summary'],[model('codex'),'Second edited summary']] as const) {
 const prepared=await controller.prepare(target);assert.ok(prepared);assert.equal(await controller.confirm(prepared!,summary),true)
 }
 assert.deepEqual(launches.map(x=>x.executionContext),[executionContext,executionContext]); assert.equal(entries.length,3)
})
test('dirty state changed after preview blocks confirmation; concurrent prepare is refused', async () => {
 let dirty=false;let resolveRead!: (v:any)=>void
 const controller=api().createAgentHandoffController({isCurrent:()=>true,isBusy:()=>false,hasUnsaved:()=>dirty,stop:async()=>{},wait:async()=>{},
 readSource:()=>new Promise(resolve=>{resolveRead=resolve}),start:async()=>assert.fail('must not launch')})
 const pending=controller.prepare(model('claude-code'));await assert.rejects(controller.prepare(model('codex')))
 resolveRead({entries:[],executionContext:null});const prepared=await pending;dirty=true
 await assert.rejects(controller.confirm(prepared!,'summary'))
})
test('live dirty buffers and durable drafts prevent handoff without discarding user edits', async () => {
 const dirty=await import('../../app/studio/_components/agentHandoffDirtyEditors.ts').catch(()=>null)
 assert.ok(dirty,'dirty editor guard is missing')
 const remove=dirty.registerAgentHandoffDirtyEditor('workspace',()=>true)
 assert.equal(dirty.hasAgentHandoffDirtyEditors('workspace'),true)
 assert.equal(dirty.hasAgentHandoffDirtyEditors('other'),false)
 remove();assert.equal(dirty.hasAgentHandoffDirtyEditors('workspace'),false)
 const store=new Map([['codevalanche:editor-draft:v1:workspace:src/file.ts',JSON.stringify({version:1,content:'new',baseline:'old'})]])
 const storage={length:store.size,key:(i:number)=>[...store.keys()][i],getItem:(key:string)=>store.get(key)??null}
 assert.equal(dirty.hasAgentHandoffDirtyEditors('workspace',storage),true)
 assert.equal(store.size,1)
})
test('handoff launch persists its clear boundary and edited summary as the native prompt in the same conversation', () => {
 const draft=api().buildAgentHandoffDraft({id:'handoff-one',conversationId:'conversation',createdAt:'2026-10-26T00:00:00.000Z',marker:'Handoff: Codex → Claude Code',nativePermission:{contractId:'claude-code',value:'codevalanche:harness-default',native:{permissionMode:'codevalanche:harness-default'}},target:model('claude-code'),summary:'My edited instructions',executionContext:{additionalFolderPaths:[],environment:{kind:'existing-worktree',path:'/checkout/task'}}})
 assert.equal(draft.conversationId,'conversation');assert.equal(draft.body,'Handoff: Codex → Claude Code\n\nMy edited instructions');assert.equal(draft.displayBody,draft.body)
 assert.deepEqual(draft.executionContext,{additionalFolderPaths:[],environment:{kind:'existing-worktree',path:'/checkout/task'}})
 assert.equal(draft.modelChoice?.harnessId,'claude-code');assert.equal(draft.nativePermission?.contractId,'claude-code')
})
test('local models on an official CLI can receive a handoff even when they share the source CLI',()=>{
 const local={...model('codex'),id:'lmstudio:local',label:'Local model',isLocalOfflineCapable:true,isLocalCodingEnabled:true,modelChoice:{harnessId:'codex',driverId:'lmstudio'}}
 assert.deepEqual(api().listAgentHandoffTargets([local],model('codex')).map(x=>x.label),['Local model'])
 assert.deepEqual(api().listAgentHandoffTargets([model('codex')],local).map(x=>x.label),['codex'])
})
test('local targets that cannot run coding are hidden',()=>{
 const local={...model('codex'),id:'lmstudio:local',isLocalOfflineCapable:true,isLocalCodingEnabled:false}
 assert.deepEqual(api().listAgentHandoffTargets([local],model('claude-code')),[])
})
test('a real process finishes its shutdown write before the successor receives the final changed file', { timeout: 5000 }, async () => {
 const {spawn}=await import('node:child_process');const {once}=await import('node:events');const fs=await import('node:fs/promises');const os=await import('node:os');const path=await import('node:path')
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'handoff-stop-'));const file=path.join(root,'last-change.txt')
 const script = [
  'const fs = require("node:fs");',
  'let stopping = false;',
  'process.on("message", (message) => {',
  '  if (message === "stop") { stopping = true; process.send("stopping"); return; }',
  '  if (message !== "finish" || !stopping) throw new Error("shutdown out of order");',
  '  fs.writeFileSync(process.argv[1], "src/final.ts");',
  '  process.disconnect();',
  '});',
  'process.send("ready");',
 ].join('\n')
 const child = spawn(process.execPath, ['-e', script, file], {stdio:['ignore','ignore','pipe','ipc'], windowsHide:true})
 let busy = true
 const closed = once(child,'close').then(() => { busy = false })
 try {
  assert.equal((await once(child,'message'))[0], 'ready')
  let delivered = ''
  const controller = api().createAgentHandoffController({
   isCurrent:()=>true,isBusy:()=>busy,hasUnsaved:()=>false,
   stop:async()=>{
    const acknowledgement = once(child,'message')
    child.send('stop')
    assert.equal((await acknowledgement)[0], 'stopping')
   },
   wait:async()=>{child.send('finish');await closed},
   readSource:async()=>({entries:[entry('agent','Stopped cleanly',[await fs.readFile(file,'utf8')])],executionContext:null}),
   start:async value=>{assert.equal(busy,false);delivered=value.summary;return true},
  })
  const prepared = await controller.prepare(model('claude-code'))
  assert.ok(prepared)
  await controller.confirm(prepared,api().buildAgentHandoffSummary(prepared.entries,k=>k))
  assert.match(delivered,/src\/final\.ts/)
  assert.equal(child.exitCode,0)
 } finally {
  if (busy) child.kill()
  await closed
  await fs.rm(root,{recursive:true,force:true})
 }
})
test('a preview cannot launch after another turn changes the history or checkout',async()=>{
 let version=1;let launches=0
 const controller=api().createAgentHandoffController({isCurrent:()=>true,isBusy:()=>false,hasUnsaved:()=>false,stop:async()=>{},wait:async()=>{},
 readSource:async()=>({entries:[entry('user',`Task ${version}`)],executionContext:null}),start:async()=>{launches++;return true}})
 const prepared=await controller.prepare(model('claude-code'));version=2
 await assert.rejects(controller.confirm(prepared!,'stale summary'),/changed/);assert.equal(launches,0)
})
test('cancelling a preview invalidates confirmation',async()=>{
 const controller=api().createAgentHandoffController({isCurrent:()=>true,isBusy:()=>false,hasUnsaved:()=>false,stop:async()=>{},wait:async()=>{},
 readSource:async()=>({entries:[],executionContext:null}),start:async()=>assert.fail('cancelled preview cannot launch')})
 const prepared=await controller.prepare(model('claude-code'));controller.discard()
 assert.equal(await controller.confirm(prepared!,'cancelled summary'),false)
})
test('23 Nov 2026: no handoff goes to Antigravity while the consumer-terms switch is on; from it, it still does', () => {
 const acp = (connectionId: string, label: string) => ({...model('acp'),id:`acp:${label}`,label,modelChoice:{harnessId:'acp',driverId:'acp',connectionId}}) as any
 const excluded = api().agentHandoffExcludedConnectionIds([{connectionId:'conn-agy',externalAgent:{agentId:'dedicated:antigravity'}},{connectionId:'conn-kimi',externalAgent:{agentId:'dedicated:kimi-code'}},{connectionId:'conn-codex'}])
 assert.deepEqual([...excluded],['conn-agy'])
 assert.deepEqual(api().listAgentHandoffTargets([acp('conn-agy','gemini'),model('claude-code')],model('codex'),excluded).map(x=>x.label),['claude-code'])
 assert.deepEqual(api().listAgentHandoffTargets([model('codex')],acp('conn-agy','gemini'),excluded).map(x=>x.label),['codex'])
})
