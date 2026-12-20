import assert from "node:assert/strict"
import test from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { requestAgentTurnJournal } from "../../lib/desktop/agentTurnJournal.ts"
import { disposeAllKernelHosts } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { astra117SupervisorExecutable } from "../_helpers/astra117NativeTestPaths.mts"

const MUTATIONS = 180
const writer = `
  const fs = require('node:fs');
  const {spawn} = require('node:child_process');
  const point = Number(process.argv[1]);
  for (let step = 0; step < point; step++) {
    const index = Math.floor(step / 4);
    const original = 'fișier ' + index + '.bin', moved = 'redenumit ' + index + '.bin';
    switch (step % 4) {
      case 0: fs.writeFileSync(original, Buffer.from([0, 255, index, 88])); break;
      case 1: fs.renameSync(original, moved); break;
      case 2: fs.writeFileSync('nou ' + index + '.bin', Buffer.from([255, 0, index])); break;
      case 3: fs.unlinkSync(moved); break;
    }
  }
  // The real owner dies while an independently detached descendant still writes.
  const detached = spawn(process.execPath, ['-e', "const fs=require('node:fs');fs.writeFileSync('descendent activ.bin','alive');setInterval(()=>fs.appendFileSync('descendent activ.bin','x'),3)"], {detached:true,stdio:'ignore'});
  const wait = setInterval(() => {
    if (!fs.existsSync('descendent activ.bin')) return;
    clearInterval(wait); console.log('reached:' + point);
  }, 2);
  setInterval(()=>{},1000);
`
const controller = `
  import { requestAgentTurnJournal } from './lib/desktop/agentTurnJournal.ts';
  import { withAgentTurnJournalSession } from './lib/desktop/agentTurnJournalLifecycle.ts';
  import { spawnAgentTurnJournalChild } from './lib/desktop/agentTurnDirectProcess.ts';
  const [root,point,body] = process.argv.slice(1);
  const receipt = await requestAgentTurnJournal({workspaceRoot:root,action:'begin',id:'real-interrupted',acquireCustody:true});
  if (!receipt.turn?.custodyRefs?.length) throw new Error('real custody missing');
  const refs = receipt.turn.custodyRefs;
  const session = {finish:async()=>{},custody:()=>refs[0],custodyRefs:()=>refs};
  const child = withAgentTurnJournalSession({runId:'real-interrupted',workspaceRoot:root,env:process.env,session},()=>
    spawnAgentTurnJournalChild(process.execPath,['-e',body,point],{cwd:root,env:process.env}));
  if (!child) throw new Error('real guardian missing');
  child.on('error',error=>{console.error(error);process.exitCode=1});
  child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
`
async function tree(root: string): Promise<Record<string,string>> {
  const result: Record<string,string> = {}
  async function visit(directory:string, relative:string) {
    for (const entry of await readdir(directory,{withFileTypes:true})) {
      const name=path.posix.join(relative,entry.name), file=path.join(directory,entry.name)
      if(entry.isDirectory()) {result[name]="directory";await visit(file,name)}
      else if(entry.isSymbolicLink()) result[name]="symlink:"+await readlink(file)
      else result[name]=(await readFile(file)).toString("hex")
    }
  }
  await visit(root,"")
  return result
}
test("180 real guardian-bound owner crashes recover every exact pre-turn tree",{skip:process.platform!=="linux",timeout:600_000},async t=>{
  const base=await mkdtemp(path.join(tmpdir(),"astra117-real-crashes-"))
  t.after(async()=>{await disposeAllKernelHosts();await rm(base,{recursive:true,force:true})})
  const helper=astra117SupervisorExecutable()
  for(let point=1;point<=MUTATIONS;point++) {
    const caseBase=path.join(base,String(point)),root=path.join(caseBase,"folder fără git șț"),profile=path.join(caseBase,"profile")
    await mkdir(root,{recursive:true});await mkdir(profile)
    await writeFile(path.join(root,".gitignore"),"ignorat/\n")
    await mkdir(path.join(root,"ignorat"));await writeFile(path.join(root,"ignorat","uman.txt"),"ignored human bytes")
    for(let index=0;index<MUTATIONS/4;index++)await writeFile(path.join(root,`fișier ${index}.bin`),Buffer.from([255,0,index,77]))
    await symlink("fișier 0.bin",path.join(root,"legătură cu spații"))
    const before=await tree(root)
    const env={...process.env,CODEVALANCHE_DESKTOP_USER_DATA_DIR:profile,CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE:helper}
    const owner=spawn(process.execPath,["--experimental-strip-types","--input-type=module","-e",controller,root,String(point),writer],{env,stdio:["ignore","pipe","pipe"]})
    let output="",error=""
    owner.stdout.on("data",chunk=>output+=chunk.toString());owner.stderr.on("data",chunk=>error+=chunk.toString())
    const exited=once(owner,"exit")
    const deadline=Date.now()+20_000
    try {
      while(!output.includes(`reached:${point}\n`)&&owner.exitCode===null&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,5))
      assert.ok(output.includes(`reached:${point}\n`),`actual mutation ${point} was not reached: ${error}`)
      owner.kill("SIGKILL")
      assert.equal((await exited)[1],"SIGKILL")
      let interrupted=false
      const recoverDeadline=Date.now()+15_000
      while(!interrupted&&Date.now()<recoverDeadline) {
        const result=await requestAgentTurnJournal({workspaceRoot:root,action:"recover",env})
        interrupted=result.recovery?.interrupted.includes("real-interrupted")??false
        if(!interrupted)await new Promise(resolve=>setTimeout(resolve,5))
      }
      assert.equal(interrupted,true,`mutation ${point} must obtain genuine native closure before replay`)
      assert.deepEqual(await tree(root),before,`mutation ${point} left a mixed or outside tree`)
      await requestAgentTurnJournal({workspaceRoot:root,action:"recover",env})
      assert.deepEqual(await tree(root),before,`mutation ${point} recovery must be idempotent`)
    } finally {owner.kill("SIGKILL")}
  }
  t.diagnostic(`ASTRA117 genuine guardian-bound SIGKILL mutation points: ${MUTATIONS}`)
})
