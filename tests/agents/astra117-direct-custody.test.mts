import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,mkdir,writeFile,rm,readFile,realpath} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import {once} from 'node:events'
import {createDirectAgentTurnCustody,currentAgentTurnOwnerBirth} from '../../lib/desktop/agentTurnJournalCustody.ts'
import {withAgentTurnJournalSession} from '../../lib/desktop/agentTurnJournalLifecycle.ts'
import {spawnAgentTurnJournalChild} from '../../lib/desktop/agentTurnDirectProcess.ts'
import {observeAgentTurnGuardianCustody,resolveAgentTurnGuardianExecutable} from '../../lib/desktop/agentTurnGuardianCustody.ts'
import {astra117SupervisorExecutable} from '../_helpers/astra117NativeTestPaths.mts'

test('a Windows direct launch cannot select the Unix-only guardian protocol',async ()=>{
  const env={CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  assert.equal(await resolveAgentTurnGuardianExecutable(env,'win32'),null)
})

test('prepared non-Linux custody uses a real parent identity receipt or remains unprovable',async ()=>{
  const helper=astra117SupervisorExecutable()
  if(process.platform!=='win32') {
    const birth=await currentAgentTurnOwnerBirth()
    assert.match(birth,/^(linux|darwin):/)
    assert.equal(await currentAgentTurnOwnerBirth({CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:helper},'darwin'),birth)
  }
  assert.equal(await currentAgentTurnOwnerBirth({CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:path.resolve('missing-agent-turn-helper')},'darwin'),'')
})

async function fixture(t:any) {
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-direct-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const root=path.join(base,'folder cu spații'),profile=path.join(base,'profile')
  await mkdir(root);await mkdir(profile)
  const workspaceRoot=await realpath(root)
  const ref=createDirectAgentTurnCustody('direct-turn',workspaceRoot)
  const state=path.join(profile,'agent-turns',createHash('sha256').update(workspaceRoot).digest('hex'),'custody')
  await mkdir(state,{recursive:true,mode:0o700})
  await writeFile(path.join(state,ref.turnId+'.json'),JSON.stringify({format:'codevalanche.agent-turn-custody/v1',workspaceRoot,turnId:ref.turnId,binding:ref.binding,ticket:ref.ticket,kind:'guardian',owner:{pid:process.pid,birth:await currentAgentTurnOwnerBirth()},phase:'prepared',attempts:[]}),{mode:0o600})
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:profile,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:astra117SupervisorExecutable()}
  const session={finish:async()=>{},custody:()=>ref,custodyRefs:()=>[ref]}
  return {base,workspaceRoot,profile,state,ref,env,session}
}

test('direct guardian preserves exact CLI arguments, environment and stdin/output', {skip:process.platform==='win32',timeout:15000}, async t=>{
  const f=await fixture(t)
  const body=`let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>{console.log(JSON.stringify({args:process.argv.slice(1),stdin:s,env:process.env,cwd:process.cwd()}));console.error('stderr unchanged')});`
  const options={cwd:f.workspaceRoot,env:{ONLY_CLI_VAR:'secret fixture value',PATH:process.env.PATH!}}
  const child=withAgentTurnJournalSession({runId:'direct-turn',workspaceRoot:f.workspaceRoot,env:f.env,session:f.session},()=>spawnAgentTurnJournalChild(process.execPath,['-e',body,'arg with spaces','șir'],options))
  assert.ok(child)
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b)
  child.stdin.end('exact bytes șț\n')
  assert.equal((await once(child,'close'))[0],0)
  const value=JSON.parse(stdout)
  assert.deepEqual(value.args,['arg with spaces','șir'])
  assert.equal(value.stdin,'exact bytes șț\n')
  assert.deepEqual(value.env,options.env)
  assert.equal(value.cwd,f.workspaceRoot)
  assert.equal(stderr,'stderr unchanged\n')
  assert.equal(await child.waitOwnedClosed?.(),true)
  const observed=await observeAgentTurnGuardianCustody({workspaceRoot:f.workspaceRoot,custody:f.ref,env:f.env,sealCurrent:true})
  assert.equal(observed.closed,true)
  assert.equal(observed.ownerDead,false)
  const record=JSON.parse(await readFile(path.join(f.state,f.ref.turnId+'.json'),'utf8'))
  assert.equal(record.phase,'closed')
})

test('closing the guardian owner capability stops its complete descendant tree', {skip:process.platform==='win32',timeout:15000},async t=>{
  const f=await fixture(t)
  const body=`const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`
  const child=withAgentTurnJournalSession({runId:'direct-turn',workspaceRoot:f.workspaceRoot,env:f.env,session:f.session},()=>spawnAgentTurnJournalChild(process.execPath,['-e',body],{cwd:f.workspaceRoot,env:{PATH:process.env.PATH!}}))
  assert.ok(child)
  child.on('error',()=>{})
  const [chunk]=await once(child.stdout,'data')
  const descendant=Number(String(chunk).trim())
  assert.ok(descendant>0);process.kill(descendant,0)
  assert.equal(await child.stopOwned?.(),true)
  await assert.rejects(async()=>process.kill(descendant,0),/ESRCH/)
  assert.equal(await child.waitOwnedClosed?.(),true)
})

test('attempt storage failure keeps the real close distinct from custody confirmation', {skip:process.platform==='win32',timeout:15000},async t=>{
  const f=await fixture(t)
  const record=path.join(f.state,f.ref.turnId+'.json')
  const script=`const fs=require('node:fs');fs.rmSync(process.argv[1]);fs.mkdirSync(process.argv[1]);process.exit(23)`
  const child=withAgentTurnJournalSession({runId:'direct-turn',workspaceRoot:f.workspaceRoot,env:f.env,session:f.session},()=>spawnAgentTurnJournalChild(process.execPath,['-e',script,record],{cwd:f.workspaceRoot,env:{PATH:process.env.PATH!}}))
  assert.ok(child)
  const closed=once(child,'close')
  assert.equal((await once(child,'exit'))[0],23)
  assert.equal((await closed)[0],23)
  assert.equal(await child.waitOwnedClosed?.(),false)
})
