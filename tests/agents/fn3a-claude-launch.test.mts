import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import {mkdtempSync,rmSync,existsSync} from "node:fs"
import os from "node:os"
import path from "node:path"
import {spawnSync} from "node:child_process"
import test from "node:test"
import { getEnvironment } from "../../lib/config/environment.ts"
import {nativeBinary} from './fn3a-live-support.mts'
import {
  gradeObservation, prepareRustSatellite, REPO_ROOT, resolveCargoExecutable, runProcessToCompletion, startSatelliteProcess,
} from "../helpers/rustSatelliteHarness.mts"

const satellite = "agent-process"
const helper = (await prepareRustSatellite(satellite))["codevalanche-agent-process-host"]
const target = path.dirname(path.dirname(helper))
const captureBuild = await runProcessToCompletion(resolveCargoExecutable(), [
  "build", "--release", "--offline", "--locked", "-j", "1", "-p", "codevalanche-claude-adapter", "--example", "capture",
], {
  cwd: path.join(REPO_ROOT, "desktop/native/rust"),
  extraEnv: { CARGO_TARGET_DIR: target },
  deadlineMs: 600_000,
  label: "build the native owner that drives the relay",
})
assert.equal(captureBuild.exitCode, 0, captureBuild.log)
const capture = nativeBinary(path.join(target, "release", "examples"), "capture")

test("Rust launches contained CLI, decodes sliced UTF8, closes stream stdin at terminal result",async()=>{
  const cwd=mkdtempSync(path.join(os.tmpdir(),"fn3a-claude-launch-"))
  try {
    const script=`process.stdin.once('data',()=>{const s=Buffer.from(JSON.stringify({type:'assistant',message:{id:'m',model:'fixture',content:[{type:'text',text:'Așa 🦀'}]}})+'\\n'+JSON.stringify({type:'result',is_error:false,result:'Așa 🦀'})+'\\n');for(const b of s)process.stdout.write(Buffer.from([b]));});process.stdin.on('end',()=>process.exit(0));`
    const input={helper,executable:process.execPath,args:["-e",script],cwd,env:{SystemRoot:getEnvironment().SystemRoot!},prompt:"hello",timeoutMs:5000}
    const owner = startSatelliteProcess(capture, [], { stdin: "pipe" })
    owner.write(JSON.stringify(input))
    owner.closeStdin()
    const frame = await owner.observeStdoutJsonLine("native turn result", 10_000)
    assert.equal(await owner.waitForExit("native owner", 10_000), 0, owner.log())
    const result = JSON.parse(owner.stdoutText())
    assert.deepEqual(gradeObservation(satellite, "completed", frame, "owned relay result"), {
      exitCode: 0, answer: "Așa 🦀", closureConfirmed: true,
    })
    assert.equal(result.exitCode,0)
    assert.equal(result.projection.answer,"Așa 🦀")
    assert.equal(result.projection.success,true)
    assert.equal(result.closureConfirmed,true)
  } finally {rmSync(cwd,{recursive:true,force:true})}
})
test("Rust fatal identity stops the child promptly without a run deadline and blocks subsequent permission callbacks",()=>{
 const cwd=mkdtempSync(path.join(os.tmpdir(),"fn3a-claude-identity-stop-"))
 try{
  const script=`const fs=require('node:fs');process.stdin.once('data',()=>{process.stdout.write(JSON.stringify({type:'system',subtype:'init',model:'wrong-model',session_id:'11111111-2222-3333-4444-555555555555'})+'\\n'+JSON.stringify({type:'control_request',request_id:'permission',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'test'}}})+'\\n');process.stdin.on('data',()=>fs.writeFileSync('callback-ran.txt','bad'));setInterval(()=>{},1000)});`
  const began=performance.now()
  const output=spawnSync(capture,[],{input:JSON.stringify({helper,executable:process.execPath,args:["-e",script],cwd,env:{SystemRoot:getEnvironment().SystemRoot!},prompt:"hello",permissionBehavior:"allow",options:{expectedIdentity:{modelId:"expected-model",sessionId:"11111111-2222-3333-4444-555555555555"}}}),encoding:"utf8",windowsHide:true,timeout:3000})
  assert.equal(output.status,0,output.stderr)
  assert.ok(performance.now()-began<2500,"identity refusal must settle independently of a turn timeout")
  const result=JSON.parse(output.stdout)
  assert.equal(result.projection.identityFailure.code,"claude_cli_executed_model_mismatch")
  assert.equal(result.closureConfirmed,true)
  assert.equal(result.exitCode,1)
  assert.deepEqual(result.controlFrames,[])
  assert.equal(existsSync(path.join(cwd,"callback-ran.txt")),false)
 }finally{rmSync(cwd,{recursive:true,force:true})}
})
test("Rust timeout retains the partial answer and confirms owned process closure",()=>{
 const cwd=mkdtempSync(path.join(os.tmpdir(),"fn3a-claude-stop-"))
 try{
  const script=`process.stdin.once('data',()=>{process.stdout.write(JSON.stringify({type:'assistant',message:{id:'m',model:'fixture',content:[{type:'text',text:'Partial answer before Stop.'}]}})+'\\n');setInterval(()=>{},1000)});`
  const output=spawnSync(capture,[],{input:JSON.stringify({helper,executable:process.execPath,args:["-e",script],cwd,env:{SystemRoot:getEnvironment().SystemRoot!},prompt:"hello",timeoutMs:350}),encoding:"utf8",windowsHide:true,timeout:5000})
  assert.equal(output.status,0,output.stderr)
  const result=JSON.parse(output.stdout)
  assert.equal(result.projection.answer,"Partial answer before Stop.")
  assert.equal(result.stopped,true)
  assert.equal(result.closureConfirmed,true)
  assert.equal(result.projection.success,false)
 }finally{rmSync(cwd,{recursive:true,force:true})}
})
test("Rust idle deadline resets on native output instead of limiting a healthy turn's duration",()=>{
 const cwd=mkdtempSync(path.join(os.tmpdir(),"fn3a-claude-idle-"))
 try{
  const script=`process.stdin.once('data',()=>{let count=0;const timer=setInterval(()=>{process.stdout.write(JSON.stringify({type:'system',subtype:'status',status:'requesting'})+'\\n');if(++count===8){clearInterval(timer);process.stdout.write(JSON.stringify({type:'result',is_error:false,result:'long healthy answer'})+'\\n')}},50)});process.stdin.on('end',()=>process.exit(0));`
  const output=spawnSync(capture,[],{input:JSON.stringify({helper,executable:process.execPath,args:["-e",script],cwd,env:{SystemRoot:getEnvironment().SystemRoot!},prompt:"hello",timeoutMs:150}),encoding:"utf8",windowsHide:true,timeout:5000})
  assert.equal(output.status,0,output.stderr)
  const result=JSON.parse(output.stdout)
  assert.equal(result.projection.answer,"long healthy answer")
  assert.equal(result.projection.success,true)
  assert.equal(result.stopped,false)
  assert.equal(result.closureConfirmed,true)
 }finally{rmSync(cwd,{recursive:true,force:true})}
})
