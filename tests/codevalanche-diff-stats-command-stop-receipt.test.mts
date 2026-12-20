import assert from 'node:assert/strict'
import type {ChildProcess} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import test,{mock} from 'node:test'

// Only termination timing is controlled. Output comes from a real isolated
// Node process through the command door's actual OS stdout/stderr pipes.
let stopChild:(child:ChildProcess)=>Promise<void>=async()=>{throw new Error('missing stop fixture')}
mock.module(new URL('../lib/codevalanche/workspace/workspaceProcessTree.ts',import.meta.url).href,{namedExports:{
 stopCodevalancheWorkspaceProcessTree:(child:ChildProcess)=>stopChild(child),
}})
const {runWorkspaceCommand}=await import('../lib/codevalanche/workspace/workspaceCommandRunner.ts')
const cwd=path.resolve(import.meta.dirname,'..')
const sourceEnv={SYSTEMROOT:process.env.SYSTEMROOT,WINDIR:process.env.WINDIR}
type ReceiptError=Error&{code?:string;timedOut?:boolean;outputExceeded?:boolean;stdout?:string;stderr?:string;stdoutBytes?:number}
function fixture(t:test.TestContext,stream:'stdout'|'stderr',lateBytes:number,keepAlive=false){
 let child:ChildProcess|null=null
 t.after(async()=>{
  if(child?.exitCode===null&&child.signalCode===null){
   const owned=child
   await new Promise<void>(resolve=>{owned.once('close',()=>resolve());owned.kill()})
  }
 })
 // The command runner closes stdin at spawn. Use a private signal independent
 // of the pipes being tested, with a deadline if the runner never stops us.
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cv-receipt-'))
 const signal=path.join(dir,'stop')
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 stopChild=async actual=>{child=actual;fs.writeFileSync(signal,'stop')}
 const script=`process.stdout.write('ready');setTimeout(()=>process.exit(2),9000);
 const poll=setInterval(()=>{
   if(!require('node:fs').existsSync(${JSON.stringify(signal)}))return
   clearInterval(poll)
   process.${stream}.write(Buffer.alloc(${lateBytes},120)${keepAlive?'':',()=>process.exit(0)'})
 },5)`
 return {run:()=>runWorkspaceCommand({command:[process.execPath,'-e',script],cwd,sourceEnv,timeoutMs:500,maxBuffer:64,captureOutputBytes:true})}
}

test('timeout receipt includes real stdout emitted after stop begins and waits for pipe close',{timeout:10000},async t=>{
 const {run}=fixture(t,'stdout',19)
 await assert.rejects(run(),(error:ReceiptError)=>{
  assert.equal(error.code,'WORKSPACE_COMMAND_TIMEOUT');assert.equal(error.timedOut,true)
  assert.equal(error.stdout,'ready'+'x'.repeat(19));assert.equal(error.stdoutBytes,24)
  assert.notEqual(error.outputExceeded,true)
  return true
 })
})

for(const stream of ['stdout','stderr'] as const)test(`late ${stream} crossing during timeout cleanup is terminal byte overflow`,{timeout:10000},async t=>{
 const {run}=fixture(t,stream,8192)
 await assert.rejects(run(),(error:ReceiptError)=>{
  assert.equal(error.code,'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');assert.equal(error.outputExceeded,true)
  assert.notEqual(error.timedOut,true)
  assert.equal(error.stdoutBytes,stream==='stdout'?8197:5)
  // execFile keeps the first 64 bytes per stream, including the part of
  // the chunk that fits. The byte count above includes the discarded tail.
  assert.equal(error.stdout,'ready'+(stream==='stdout'?'x'.repeat(59):''))
  assert.equal(error.stderr,stream==='stderr'?'x'.repeat(64):'')
  return true
 })
})

test('a closed child is not published until the tree termination operation also settles',{timeout:10000},async t=>{
 const {run}=fixture(t,'stdout',19)
 const closed=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
 const sendStop=stopChild
 stopChild=async child=>{
  child.once('close',()=>closed.resolve())
  await sendStop(child)
  await release.promise
 }
 let published=false
 const result=run().then(()=>{published=true},error=>{published=true;return error as ReceiptError})
 t.after(()=>release.resolve())
 await closed.promise
 assert.equal(published,false,'close alone cannot prove tree termination is complete')
 release.resolve()
 const error=await result
 assert.equal(error?.code,'WORKSPACE_COMMAND_TIMEOUT');assert.equal(error?.stdoutBytes,24)
})

test('a child that never closes cannot provide a trusted partial receipt',{timeout:10000},async t=>{
 const {run}=fixture(t,'stdout',19,true)
 await assert.rejects(run(),(error:ReceiptError)=>{
  assert.equal(error.code,'WORKSPACE_COMMAND_STOP_UNSETTLED')
  assert.equal('stdoutBytes' in error,false)
  assert.notEqual(error.timedOut,true)
  return true
 })
})

test('failed tree termination cannot provide a trusted receipt even when output pipes close',{timeout:10000},async t=>{
 const {run}=fixture(t,'stdout',19)
 const sendStop=stopChild
 stopChild=async child=>{await sendStop(child);throw new Error('controlled termination refusal')}
 await assert.rejects(run(),(error:ReceiptError)=>{
  assert.equal(error.code,'WORKSPACE_COMMAND_STOP_UNSETTLED')
  assert.equal('stdoutBytes' in error,false)
  assert.notEqual(error.timedOut,true)
  return true
 })
})
