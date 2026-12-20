import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,mkdir,writeFile,readFile,rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { recoverAgentTurnsOnWorkspaceOpen } from '../../lib/codevalanche/workspace/workspaceAgentTurnRecovery.ts'
import { disposeAllKernelHosts } from '../../lib/desktop/codevalancheNativeKernelHostPool.ts'

test('workspace-open recovery skips profiles without turn history',async()=>{
  assert.equal(await recoverAgentTurnsOnWorkspaceOpen('/irrelevant',{}),null)
})
test('workspace-open recovery restores orphaned external edits before a caller reads the folder',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-open-'))
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const root=path.join(base,'workspace'),profile=path.join(base,'profile')
  await mkdir(root);await mkdir(profile);await writeFile(path.join(root,'human.txt'),'before')
  const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:profile}
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',`
    import { requestAgentTurnJournal } from './lib/desktop/agentTurnJournal.ts';
    import { writeFileSync } from 'node:fs';
    await requestAgentTurnJournal({workspaceRoot:process.argv[1],action:'begin',id:'interrupted-at-startup'});
    writeFileSync(process.argv[1]+'/human.txt','external partial change');process.exit(0);
  `,root],{env,encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  assert.equal(await readFile(path.join(root,'human.txt'),'utf8'),'external partial change')
  const recovered=await recoverAgentTurnsOnWorkspaceOpen(root,env)
  assert.deepEqual(recovered?.interrupted,['interrupted-at-startup'])
  assert.equal(await readFile(path.join(root,'human.txt'),'utf8'),'before')
})

test('the existing workspace durability inspection performs turn recovery on open',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-inspect-'))
  const previous=process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  t.after(async()=>{if(previous===undefined)delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;else process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=previous;await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const root=path.join(base,'workspace'),profile=path.join(base,'profile')
  await mkdir(root);await mkdir(profile);await writeFile(path.join(root,'human.txt'),'before')
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=profile
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',`
    import { requestAgentTurnJournal } from './lib/desktop/agentTurnJournal.ts';
    import { writeFileSync } from 'node:fs';
    await requestAgentTurnJournal({workspaceRoot:process.argv[1],action:'begin',id:'open-recovery'});
    writeFileSync(process.argv[1]+'/human.txt','partial');process.exit(0);
  `,root],{env:process.env,encoding:'utf8'})
  assert.equal(child.status,0,child.stderr)
  const {inspectWorkspaceDurabilityOnOpen}=await import('../../lib/codevalanche/workspace/workspaceMutationJournal.ts')
  await inspectWorkspaceDurabilityOnOpen(root)
  assert.equal(await readFile(path.join(root,'human.txt'),'utf8'),'before')
})

for (const recoveryRequiresContainment of [false,true]) test(recoveryRequiresContainment
  ? 'workspace open leaves an orphaned native turn and its interrupted inner write untouched without containment proof'
  : 'workspace open recovers an interrupted inner write before restoring the outer agent turn',async t=>{
  const {copyFile,chmod}=await import('node:fs/promises')
  const {existsSync,readFileSync}=await import('node:fs')
  const {applyCodevalancheWorkspaceMutationWithRustKernel,CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR}=await import('../../lib/codevalanche/workspace/workspaceMutationEngine.ts')
  const {inspectKernelHost}=await import('../../lib/desktop/codevalancheNativeKernelHostPool.ts')
  const {resolveCodevalancheKernelHostPath}=await import('../../lib/desktop/codevalancheKernelHostPath.ts')
  const base=await mkdtemp(path.join(os.tmpdir(),'astra117-nested-open-'))
  const previousProfile=process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  const previousHost=process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH
  t.after(async()=>{
    await rm(path.join(base,'parked.txt'),{force:true})
    await disposeAllKernelHosts()
    if(previousProfile===undefined)delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;else process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=previousProfile
    if(previousHost===undefined)delete process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH;else process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH=previousHost
    await rm(base,{recursive:true,force:true})
  })
  const root=path.join(base,'workspace'),profile=path.join(base,'profile'),privateBin=path.join(base,'bin')
  await mkdir(root);await mkdir(profile);await mkdir(privateBin)
  const originalHost=resolveCodevalancheKernelHostPath()
  assert.ok(originalHost,'Build the native host with npm run test:prepare-native')
  const host=path.join(privateBin,path.basename(originalHost))
  await copyFile(originalHost,host);await chmod(host,0o755)
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=profile
  process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH=host
  const file=path.join(root,'human.txt'),other=path.join(root,'other.txt')
  await writeFile(file,'before turn');await writeFile(other,'other before turn')
  const owner=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',`
    import { requestAgentTurnJournal } from './lib/desktop/agentTurnJournal.ts';
    import { writeFileSync } from 'node:fs';
    await requestAgentTurnJournal({workspaceRoot:process.argv[1],action:'begin',id:'outer-interrupted',recoveryRequiresContainment:${recoveryRequiresContainment}});
    writeFileSync(process.argv[1]+'/human.txt','external intermediate');
    process.exit(0);
  `,root],{env:process.env,encoding:'utf8'})
  assert.equal(owner.status,0,owner.stderr)
  const ack=path.join(base,'parked.txt')
  await writeFile(path.join(privateBin,'codevalanche-workspace-mutation-test-pause.json'),JSON.stringify({afterOps:1,ackPath:ack}))
  // An old supplied clock lets the real dead-owner quarantine expire without a wall-clock sleep.
  const applying=applyCodevalancheWorkspaceMutationWithRustKernel({workspaceRoot:root,batchId:'nested-interrupted',summary:'inner application write interrupted',
    entries:[{relativePath:'human.txt',previousContent:'external intermediate',content:'inner partial'},
      {relativePath:'other.txt',previousContent:'other before turn',content:'other inner'}],nowMs:Date.now()-120_001,
    env:process.env}).then(()=>false,()=>true)
  const deadline=Date.now()+20_000
  while(!existsSync(ack)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,2))
  assert.equal(existsSync(ack),true,'The real host must acknowledge a published inner operation before the kill')
  assert.equal(readFileSync(ack,'utf8').trim(),'1')
  assert.equal(await readFile(file,'utf8'),'inner partial')
  assert.equal(await readFile(other,'utf8'),'other before turn')
  const hostPid=inspectKernelHost(host,['workspace_write'])?.pid
  assert.ok(hostPid,'The private host must be identifiable by executable and capability')
  process.kill(hostPid,'SIGKILL')
  assert.equal(await applying,true,'The inner transaction must actually be interrupted')
  await disposeAllKernelHosts()
  const lock=JSON.parse(await readFile(path.join(root,CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR,'root.lock'),'utf8'))
  assert.equal(lock.pid,hostPid)
  const {inspectWorkspaceDurabilityOnOpen,getWorkspaceMutationJournalPath}=await import('../../lib/codevalanche/workspace/workspaceMutationJournal.ts')
  let legacyCompletionCalled=false
  if(recoveryRequiresContainment){
    const {createHash}=await import('node:crypto')
    const sha=createHash('sha256').update('inner partial').digest('hex')
    await writeFile(getWorkspaceMutationJournalPath(root),JSON.stringify({version:1,workspaceId:'workspace',runId:'legacy-inner',source:'test',actor:'user',summary:'pending legacy completion',turnId:null,createdAt:new Date().toISOString(),files:[{relativePath:'human.txt',action:'write',contentSha256:sha,previousContentSha256:sha}]}))
  }
  const status=await inspectWorkspaceDurabilityOnOpen(root,{recoveryFailure:'report',completeRecoveredMutation:async()=>{legacyCompletionCalled=true;return true}})
  if(recoveryRequiresContainment){
    assert.equal(await readFile(file,'utf8'),'inner partial','Even inner transaction rollback requires native containment proof')
    assert.equal(await readFile(other,'utf8'),'other before turn')
    assert.deepEqual(status.rustRecovery.rolledBack,[])
    assert.equal(status.rustRecovery.clean,false)
    assert.equal(status.rustRecovery.failed.some(reason=>reason.includes('containment')),true)
    assert.equal(legacyCompletionCalled,false,'Legacy completion must also wait for native containment')
    assert.equal(existsSync(getWorkspaceMutationJournalPath(root)),true)
    return
  }
  assert.deepEqual(status.rustRecovery.rolledBack,['nested-interrupted'],'Inner recovery must run rather than losing its journal during the outer restore')
  assert.equal(await readFile(file,'utf8'),'before turn','An inner pre-image must never reintroduce the external intermediate bytes after the turn rollback')
  assert.equal(await readFile(other,'utf8'),'other before turn')
})
