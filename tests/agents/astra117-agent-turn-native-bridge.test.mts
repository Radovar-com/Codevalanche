import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import test from "node:test"
import { requestAgentTurnJournal, AgentTurnJournalError } from "../../lib/desktop/agentTurnJournal.ts"
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"
import { disposeAllKernelHosts } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { astra117SupervisorExecutable } from "../_helpers/astra117NativeTestPaths.mts"

test("real native bridge lists without restoring, recovers dead turns on request and preserves manual edit conflicts", {timeout:20_000}, async () => {
  const executable = resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable, "Run with CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH pointing to a built native host")
  const base = await mkdtemp(path.join(os.tmpdir(), "astra117-bridge-"))
  const workspaceRoot = path.join(base, "work")
  await mkdir(workspaceRoot)
  const env = {...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,"profile"),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable}
  const file = path.join(workspaceRoot,"șantier cu spații.bin")
  try {
    await writeFile(file, new Uint8Array([0,255,1]))
    const begun = await requestAgentTurnJournal({workspaceRoot,action:"begin",id:"turn-1",recoveryRequiresContainment:true,env})
    assert.equal(begun.turn?.status,"active")
    await writeFile(file,new Uint8Array([0,254,2]))
    assert.equal((await requestAgentTurnJournal({workspaceRoot,action:"finish",id:"turn-1",env})).turn?.status,"complete")
    await writeFile(file,new Uint8Array([7,7,7]))
    await assert.rejects(requestAgentTurnJournal({workspaceRoot,action:"undo",id:"turn-1",env}), (error:unknown) => error instanceof AgentTurnJournalError && error.code === "stale_baseline" && error.path === "șantier cu spații.bin")
    assert.deepEqual(await readFile(file),Buffer.from([7,7,7]))
    await writeFile(file,new Uint8Array([0,254,2]))
    await requestAgentTurnJournal({workspaceRoot,action:"undo",id:"turn-1",env})
    assert.deepEqual(await readFile(file),Buffer.from([0,255,1]))
    await requestAgentTurnJournal({workspaceRoot,action:"redo",id:"turn-1",env})
    assert.deepEqual(await readFile(file),Buffer.from([0,254,2]))
    await requestAgentTurnJournal({workspaceRoot,action:"begin",id:"unsettled-turn",env})
    await writeFile(file,new Uint8Array([4,4,4]))
    assert.equal((await requestAgentTurnJournal({workspaceRoot,action:"abandon",id:"unsettled-turn",env})).turn?.status,"unavailable")
    await requestAgentTurnJournal({workspaceRoot,action:"recover",env})
    assert.deepEqual(await readFile(file),Buffer.from([4,4,4]))
    await writeFile(file,new Uint8Array([0,254,2]))
    const script = `import {requestAgentTurnJournal} from ${JSON.stringify(new URL("../../lib/desktop/agentTurnJournal.ts",import.meta.url).href)}; await requestAgentTurnJournal({workspaceRoot:${JSON.stringify(workspaceRoot)},action:'begin',id:'dead-turn'}); process.exit(0)`
    const child = spawn(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{env,stdio:["ignore","ignore","pipe"]})
    let stderr="";child.stderr.on("data",data=>stderr+=data)
    const [code] = await once(child,"exit")
    assert.equal(code,0,stderr)
    await writeFile(file,new Uint8Array([9,9,9]))
    const read = await requestAgentTurnJournal({workspaceRoot,action:"list",env})
    assert.equal(read.turns?.find(turn=>turn.id==="dead-turn")?.status,"active")
    assert.deepEqual(await readFile(file),Buffer.from([9,9,9]))
    await requestAgentTurnJournal({workspaceRoot,action:"recover",env})
    const listed = await requestAgentTurnJournal({workspaceRoot,action:"list",env})
    assert.equal(listed.turns?.find(turn=>turn.id==="dead-turn")?.status,"interrupted")
    assert.deepEqual(await readFile(file),Buffer.from([0,254,2]))
  } finally {
    await disposeAllKernelHosts()
    await rm(base,{recursive:true,force:true})
  }
})

test("dead JavaScript owner cannot authorize rollback while an independent native writer survives", {timeout:20_000}, async t => {
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable,"Run with a built native host")
  const base=await mkdtemp(path.join(os.tmpdir(),"astra117-surviving-writer-"))
  const workspaceRoot=path.join(base,"workspace"),file=path.join(workspaceRoot,"human.txt")
  await mkdir(workspaceRoot);await writeFile(file,"before")
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,"profile"),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable}
  let writer:ReturnType<typeof spawn>|undefined
  t.after(async()=>{writer?.kill("SIGKILL");await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const ownerScript=`import {requestAgentTurnJournal} from ${JSON.stringify(new URL("../../lib/desktop/agentTurnJournal.ts",import.meta.url).href)}; await requestAgentTurnJournal({workspaceRoot:process.argv[1],action:'begin',id:'guarded-turn',recoveryRequiresContainment:true});process.exit(0)`
  const owner=spawn(process.execPath,["--experimental-strip-types","--input-type=module","-e",ownerScript,workspaceRoot],{env,stdio:["ignore","ignore","pipe"]})
  let ownerErrors="";owner.stderr.on("data",data=>ownerErrors+=data)
  assert.equal((await once(owner,"exit"))[0],0,ownerErrors)
  const writerScript=`
    import {requestFromKernelHost,inspectKernelHost,disposeAllKernelHosts} from ${JSON.stringify(new URL("../../lib/desktop/codevalancheNativeKernelHostPool.ts",import.meta.url).href)};
    const executablePath=process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH;
    const write=content=>requestFromKernelHost({executablePath,capabilities:['workspace_write'],request:{type:'fsWriteAtomic',path:process.argv[1],content,encoding:'utf8',createParents:false,nowMs:Date.now()}});
    await write('surviving native write');
    console.log(inspectKernelHost(executablePath,['workspace_write']).pid);
    process.stdin.once('data',async()=>{await write('native writer continued');await disposeAllKernelHosts();process.exit(0)});
  `
  writer=spawn(process.execPath,["--experimental-strip-types","--input-type=module","-e",writerScript,file],{env,stdio:["pipe","pipe","pipe"]})
  const [ready]=await once(writer.stdout!,"data")
  const nativePid=Number(String(ready).trim())
  assert.ok(Number.isSafeInteger(nativePid)&&nativePid>0)
  process.kill(nativePid,0)
  assert.equal(await readFile(file,"utf8"),"surviving native write")
  const recovered=await requestAgentTurnJournal({workspaceRoot,action:"recover",env})
  assert.equal(await readFile(file,"utf8"),"surviving native write","No write is allowed without proof the native writer has stopped")
  assert.deepEqual(recovered.recovery?.blocked,["guarded-turn"])
  assert.deepEqual(recovered.recovery?.completed,[])
  assert.deepEqual(recovered.recovery?.interrupted,[])
  process.kill(nativePid,0)
  writer.stdin!.write("continue\n")
  assert.equal((await once(writer,"exit"))[0],0)
  assert.equal(await readFile(file,"utf8"),"native writer continued")
})

test("handoff persists the old after-image as the next turn's exact baseline", {timeout:20_000}, async t => {
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable,"Run with a built native host")
  const base=await mkdtemp(path.join(os.tmpdir(),"astra117-handoff-"))
  const workspaceRoot=path.join(base,"workspace"),file=path.join(workspaceRoot,"handoff.bin")
  await mkdir(workspaceRoot);await writeFile(file,new Uint8Array([0,1,2]))
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,"profile"),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  await requestAgentTurnJournal({workspaceRoot,action:"begin",id:"first",env})
  await writeFile(file,new Uint8Array([3,4,5]))
  const second=await requestAgentTurnJournal({workspaceRoot,action:"handoff",id:"second",previousId:"first",env})
  assert.equal(second.turn?.id,"second")
  assert.equal(second.turn?.status,"active")
  const afterHandoff=await requestAgentTurnJournal({workspaceRoot,action:"list",env})
  assert.equal(afterHandoff.turns?.find(turn=>turn.id==="first")?.status,"complete")
  await writeFile(file,new Uint8Array([6,7,8]))
  await requestAgentTurnJournal({workspaceRoot,action:"finish",id:"second",env})
  await requestAgentTurnJournal({workspaceRoot,action:"undo",id:"second",env})
  assert.deepEqual(await readFile(file),Buffer.from([3,4,5]))
  await requestAgentTurnJournal({workspaceRoot,action:"undo",id:"first",env})
  assert.deepEqual(await readFile(file),Buffer.from([0,1,2]))
  await requestAgentTurnJournal({workspaceRoot,action:"redo",id:"first",env})
  await requestAgentTurnJournal({workspaceRoot,action:"redo",id:"second",env})
  assert.deepEqual(await readFile(file),Buffer.from([6,7,8]))
})

test("a journaled direct CLI closes genuine custody before normal undo and redo", {skip:process.platform==='win32',timeout:30000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-genuine-direct-'))
  const workspaceRoot=path.join(base,'workspace'),file=path.join(workspaceRoot,'real.bin')
  await mkdir(workspaceRoot);await writeFile(file,new Uint8Array([0,1,255]))
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {createDefaultClaudeCliSpawn}=await import('../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts')
  const session=await beginAgentTurnJournalSession({runId:'real-direct',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  assert.equal(session.custody?.()?.kind,'guardian')
  const child=withAgentTurnJournalSession(session,()=>createDefaultClaudeCliSpawn()(process.execPath,['-e',`require('node:fs').writeFileSync('real.bin',Buffer.from([0,2,254]));process.stdout.write('unchanged official output')`],{cwd:workspaceRoot,env:{PATH:process.env.PATH!},stdin:''}))
  let output='';child.stdout?.on('data',b=>output+=b);child.on('error',()=>{})
  assert.equal((await once(child as any,'close'))[0],0)
  assert.equal(output,'unchanged official output')
  await session.finish()
  const listed=await requestAgentTurnJournal({workspaceRoot,action:'list',env})
  assert.equal(listed.turns?.find(turn=>turn.id==='real-direct')?.status,'complete')
  await requestAgentTurnJournal({workspaceRoot,id:'real-direct',action:'undo',env})
  assert.deepEqual(await readFile(file),Buffer.from([0,1,255]))
  await requestAgentTurnJournal({workspaceRoot,id:'real-direct',action:'redo',env})
  assert.deepEqual(await readFile(file),Buffer.from([0,2,254]))
})

test("finishing one turn cannot seal another turn's prepared writer scope", {skip:process.platform==='win32',timeout:20000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-seal-scope-'))
  const workspaceRoot=path.join(base,'workspace')
  await mkdir(workspaceRoot)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  await requestAgentTurnJournal({workspaceRoot,id:'first',action:'begin',acquireCustody:true,custodyKind:'guardian',env})
  const second=await requestAgentTurnJournal({workspaceRoot,id:'second',previousId:'first',action:'handoff',acquireCustody:true,custodyKind:'guardian',env})
  const ref=second.turn!.custodyRefs!.at(-1)!
  await assert.rejects(requestAgentTurnJournal({workspaceRoot,id:'first',action:'finish',env}),/only active turns can finish/)
  const {createHash}=await import('node:crypto')
  const file=path.join(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR,'agent-turns',createHash('sha256').update(workspaceRoot).digest('hex'),'custody',ref.turnId+'.json')
  const record=JSON.parse(await readFile(file,'utf8'))
  assert.equal(record.phase,'prepared','only the selected finished producer may prevent future launches')
})

test("dead CLI owner is recovered only after the actual guardian contains all descendants", {skip:process.platform==='win32',timeout:30000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-owner-killed-'))
  const workspaceRoot=path.join(base,'workspace'),file=path.join(workspaceRoot,'source.txt')
  await mkdir(workspaceRoot);await writeFile(file,'before turn')
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  let owner:ReturnType<typeof spawn>|undefined
  t.after(async()=>{owner?.kill('SIGKILL');await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const helper=new URL('../../lib/desktop/agentTurnJournalLifecycle.ts',import.meta.url).href
  const direct=new URL('../../lib/desktop/agentTurnDirectProcess.ts',import.meta.url).href
  const script=`import {beginAgentTurnJournalSession,withAgentTurnJournalSession} from ${JSON.stringify(helper)};import {spawnAgentTurnJournalChild} from ${JSON.stringify(direct)};
    const workspaceRoot=process.argv[1];const session=await beginAgentTurnJournalSession({runId:'killed-owner',workspaceRoot,env:process.env,recoveryRequiresContainment:true,custodyKind:'guardian'});
    if(!session.custody?.())throw Error('custody missing');
    const cli=withAgentTurnJournalSession(session,()=>spawnAgentTurnJournalChild(process.execPath,['-e',\`const fs=require('node:fs');fs.writeFileSync('source.txt','partial agent write');fs.writeFileSync('created.bin',Buffer.from([0,255]));console.log('ready');setInterval(()=>{},1000)\`],{cwd:workspaceRoot,env:{PATH:process.env.PATH}}));cli.stdout.pipe(process.stdout);cli.on('error',e=>console.error(e.message));`
  owner=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',script,workspaceRoot],{env,stdio:['ignore','pipe','pipe']})
  let stderr='';owner.stderr!.on('data',b=>stderr+=b)
  const ready=await Promise.race([once(owner.stdout!,'data'),once(owner,'exit').then(()=>{throw Error(stderr||'owner exited before ready')})])
  assert.match(String(ready[0]),/ready/)
  assert.equal(await readFile(file,'utf8'),'partial agent write')
  owner.kill('SIGKILL');await once(owner,'exit')
  const deadline=Date.now()+5000
  let recovered
  do {
    recovered=await requestAgentTurnJournal({workspaceRoot,action:'recover',env})
    if(recovered.recovery?.interrupted.includes('killed-owner'))break
    await new Promise(resolve=>setTimeout(resolve,10))
  } while(Date.now()<deadline)
  assert.deepEqual(recovered.recovery?.blocked,[])
  assert.ok(recovered.recovery?.interrupted.includes('killed-owner'))
  assert.equal(await readFile(file,'utf8'),'before turn')
  await assert.rejects(readFile(path.join(workspaceRoot,'created.bin')),{code:'ENOENT'})
})

test("missing guardian retires protection before preserving the existing CLI launch", {timeout:20000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-guardian-missing-'))
  const workspaceRoot=path.join(base,'workspace')
  await mkdir(workspaceRoot)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:path.join(base,'helper-is-missing')}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {createDefaultClaudeCliSpawn}=await import('../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts')
  const session=await beginAgentTurnJournalSession({runId:'missing-guardian',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  assert.ok(session.custody?.())
  const child=withAgentTurnJournalSession(session,()=>createDefaultClaudeCliSpawn()(process.execPath,['-e',`require('node:fs').writeFileSync('continued.txt','real CLI work');process.stdout.write('real result')`],{cwd:workspaceRoot,env:{PATH:process.env.PATH!},stdin:''}))
  let output='';child.stdout?.on('data',b=>output+=b);child.on('error',()=>{})
  assert.equal((await once(child as any,'close'))[0],0)
  assert.equal(output,'real result')
  assert.equal(await readFile(path.join(workspaceRoot,'continued.txt'),'utf8'),'real CLI work')
  const records=await requestAgentTurnJournal({workspaceRoot,action:'list',env})
  assert.equal(records.turns?.find(turn=>turn.id==='missing-guardian')?.status,'unavailable')
  const preflight=await requestAgentTurnJournal({workspaceRoot,action:'preflight',env})
  assert.deepEqual(preflight.recovery?.blocked,['missing-guardian'])
})

test("a reused live PID cannot hide an orphan whose physical birth differs", {timeout:20000},async t=>{
  if(process.platform!=='linux'){t.skip('Linux physical birth fixture');return}
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-pid-reuse-'))
  const workspaceRoot=path.join(base,'workspace'),file=path.join(workspaceRoot,'source.txt')
  await mkdir(workspaceRoot);await writeFile(file,'before')
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const begun=await requestAgentTurnJournal({workspaceRoot,id:'old-generation',action:'begin',acquireCustody:true,custodyKind:'guardian',recoveryRequiresContainment:true,env})
  const reference=begun.turn!.custodyRefs![0]!
  const {createHash}=await import('node:crypto')
  const recordFile=path.join(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR,'agent-turns',createHash('sha256').update(workspaceRoot).digest('hex'),'custody',reference.turnId+'.json')
  const record=JSON.parse(await readFile(recordFile,'utf8'))
  const ticks=record.owner.birth.slice(record.owner.birth.lastIndexOf(':')+1)
  record.owner.birth=record.owner.birth.slice(0,record.owner.birth.lastIndexOf(':')+1)+(BigInt(ticks)-1n).toString()
  await writeFile(recordFile,JSON.stringify(record),{mode:0o600})
  await writeFile(file,'old process partial edit')
  process.kill(process.pid,0)
  const next=await requestAgentTurnJournal({workspaceRoot,id:'new-generation',action:'begin',acquireCustody:true,custodyKind:'guardian',env})
  assert.equal(next.turn?.status,'active','a proved dead physical owner cannot block the next captured turn')
  const listed=await requestAgentTurnJournal({workspaceRoot,action:'list',env})
  assert.equal(listed.turns?.find(turn=>turn.id==='old-generation')?.status,'interrupted')
  assert.equal(await readFile(file,'utf8'),'before')
})

test("a kill requested during custody setup reaches the unchanged fallback CLI", {timeout:10000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-setup-kill-'))
  const workspaceRoot=path.join(base,'workspace')
  await mkdir(workspaceRoot)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:path.join(base,'missing-helper')}
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {spawnAgentTurnJournalChild}=await import('../../lib/desktop/agentTurnDirectProcess.ts')
  const session=await beginAgentTurnJournalSession({runId:'setup-kill',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  const child=withAgentTurnJournalSession(session,()=>spawnAgentTurnJournalChild(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:workspaceRoot,env:{PATH:process.env.PATH!}}))
  assert.ok(child)
  t.after(async()=>{child.kill('SIGKILL');await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const closed=once(child,'close')
  child.kill('SIGTERM')
  let timer:ReturnType<typeof setTimeout>|undefined
  try {
    const [code,signal]=await Promise.race([closed,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('pending kill was lost before the child started')),1500)})])
    assert.equal(code,null)
    assert.equal(signal,'SIGTERM')
  }finally{if(timer)clearTimeout(timer)}
})

test("an unlaunchable guardian retires protection before the original CLI runs", {timeout:10000},async t=>{
  if(process.platform==='win32'){t.skip('Unix interpreter failure fixture');return}
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-helper-start-failed-'))
  const workspaceRoot=path.join(base,'workspace'),helper=path.join(base,'executable-helper')
  await mkdir(workspaceRoot);await writeFile(helper,'#!/this-interpreter-does-not-exist\n');await chmod(helper,0o700)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:helper}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {spawnAgentTurnJournalChild}=await import('../../lib/desktop/agentTurnDirectProcess.ts')
  const session=await beginAgentTurnJournalSession({runId:'start-failed',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  const child=withAgentTurnJournalSession(session,()=>spawnAgentTurnJournalChild(process.execPath,['-e',`process.stdout.write('original CLI result')`],{cwd:workspaceRoot,env:{PATH:process.env.PATH!}}))
  assert.ok(child)
  let stdout='';child.stdout.on('data',b=>stdout+=b)
  child.stdin.end()
  assert.equal((await once(child,'close'))[0],0)
  assert.equal(stdout,'original CLI result')
  const records=await requestAgentTurnJournal({workspaceRoot,action:'list',env})
  assert.equal(records.turns?.find(turn=>turn.id==='start-failed')?.status,'unavailable')
})

test("a scoped no-target guardian failure preserves the queued official CLI stdin exactly once", {timeout:10000},async t=>{
  if(process.platform==='win32'){t.skip('Unix private descriptor fixture');return}
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-no-target-'))
  const workspaceRoot=path.join(base,'workspace'),helper=path.join(base,'guardian-no-target')
  await mkdir(workspaceRoot)
  await writeFile(helper,`#!${process.execPath}\nconst fs=require('node:fs');const p=process.argv[3],launch=JSON.parse(fs.readFileSync(p,'utf8'));fs.unlinkSync(p);fs.writeSync(5,JSON.stringify({format:'codevalanche.agent-turn-guardian-live/v1',event:'targetLaunchFailed',attemptId:launch.attemptId,processIdentity:launch.processIdentity,noTargetStarted:true})+'\\n');process.exit(74)`)
  await chmod(helper,0o700)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:helper}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {spawnAgentTurnJournalChild}=await import('../../lib/desktop/agentTurnDirectProcess.ts')
  const session=await beginAgentTurnJournalSession({runId:'no-target',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  const child=withAgentTurnJournalSession(session,()=>spawnAgentTurnJournalChild(process.execPath,['-e',`let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>process.stdout.write(s))`],{cwd:workspaceRoot,env:{PATH:process.env.PATH!}}))
  assert.ok(child)
  let stdout='';child.stdout.on('data',b=>stdout+=b)
  child.stdin.write('exact initial ');child.stdin.end('șț prompt\n')
  assert.equal((await once(child,'close'))[0],0)
  assert.equal(stdout,'exact initial șț prompt\n')
  const records=await requestAgentTurnJournal({workspaceRoot,action:'list',env})
  assert.equal(records.turns?.find(turn=>turn.id==='no-target')?.status,'unavailable')
})

test("a corrupt custody ticket preserves model execution after the real snapshot is durably fenced", {timeout:15000},async t=>{
  const executable=resolveCodevalancheKernelHostPath({env:process.env})
  assert.ok(executable)
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-corrupt-ticket-'))
  const workspaceRoot=path.join(base,'workspace')
  await mkdir(workspaceRoot)
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(base,'profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:executable,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const {beginAgentTurnJournalSession,withAgentTurnJournalSession}=await import('../../lib/desktop/agentTurnJournalLifecycle.ts')
  const {spawnAgentTurnJournalChild}=await import('../../lib/desktop/agentTurnDirectProcess.ts')
  const session=await beginAgentTurnJournalSession({runId:'corrupt-ticket',workspaceRoot,env,recoveryRequiresContainment:true,custodyKind:'guardian'})
  const reference=session.custody!()!
  const {createHash}=await import('node:crypto')
  const file=path.join(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR,'agent-turns',createHash('sha256').update(workspaceRoot).digest('hex'),'custody',reference.turnId+'.json')
  await rm(file);await mkdir(file)
  const body=`let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>{require('node:fs').writeFileSync('continued.txt','actual model work');process.stdout.write(JSON.stringify({args:process.argv.slice(1),stdin:s,login:process.env.HUMAN_LOGIN}))})`
  const child=withAgentTurnJournalSession(session,()=>spawnAgentTurnJournalChild(process.execPath,['-e',body,'șir cu spații'],{cwd:workspaceRoot,env:{PATH:process.env.PATH!,HUMAN_LOGIN:'unchanged fixture'}}))
  assert.ok(child)
  let stdout='';child.stdout.on('data',b=>stdout+=b)
  child.stdin.write('prompt ');child.stdin.end('nemodificat șț\n')
  assert.equal((await once(child,'close'))[0],0)
  assert.deepEqual(JSON.parse(stdout),{args:['șir cu spații'],stdin:'prompt nemodificat șț\n',login:'unchanged fixture'})
  const turn=(await requestAgentTurnJournal({workspaceRoot,action:'list',env})).turns?.find(turn=>turn.id==='corrupt-ticket')
  assert.equal(turn?.status,'unavailable')
  assert.equal(turn?.recoveryRequiresContainment,true)
  assert.deepEqual((await requestAgentTurnJournal({workspaceRoot,action:'preflight',env})).recovery?.blocked,['corrupt-ticket'])
  await assert.rejects(requestAgentTurnJournal({workspaceRoot,action:'undo',id:'corrupt-ticket',env}))
  assert.equal(await readFile(path.join(workspaceRoot,'continued.txt'),'utf8'),'actual model work')
})
