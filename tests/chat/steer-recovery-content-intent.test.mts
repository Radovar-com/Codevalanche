import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { createAgentChatSteerUiRuntime } = await import("../../app/studio/_components/containers/agentChatSteerUiRuntime.ts")
const { SteerReceiptSchema } = await import("../../lib/agent/codevalancheSteerWire.ts")
const { steerBodyHash, steerIntentKey } = await import("../_helpers/steerReceiptHash.mts")

async function durableStorage() {
  const root=path.join(process.env.FN3_TEST_ROOT ?? path.resolve(import.meta.dirname,"../../.codex-temp"),"steer-recovery-tests")
  await mkdir(root,{recursive:true});const directory=await mkdtemp(path.join(root,"case-"));
  const name=(key:string)=>path.join(directory,createHash("sha256").update(key).digest("hex")+".json")
  const storage={
    async read(key:string){try{return JSON.parse(await readFile(name(key),"utf8"))}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error}},
    async change(key:string,update:(current:any)=>any){const next=update(await storage.read(key));const temporary=name(key)+".tmp";await writeFile(temporary,JSON.stringify(next));await rename(temporary,name(key));return structuredClone(next)},
    async page(namespace:string){const rows=await Promise.all((await readdir(directory)).filter(file=>file.endsWith(".json")).map(async file=>JSON.parse(await readFile(path.join(directory,file),"utf8"))));return {records:rows.filter(row=>row.namespace===namespace),next:null}},
  }
  return storage
}
const identity={authorityKey:"authority",tenantId:"tenant",userId:"owner",workspaceId:"workspace",conversationId:"conversation",runId:"run_original" as string|null,turnId:null,harnessId:"codex",driverId:"codex",accountKey:"account",modelId:"model"}
function windowState(storage:any,revision:string,body="",accepted:boolean|"away"=false,beforeReply?:()=>Promise<void>) {
  const state={body,revision,away:false,remembered:[] as string[],forgotten:[] as string[],changes:[] as string[],notices:0,requests:[] as any[],projected:[] as string[],unconfirmed:[] as string[]}
  const runtime=createAgentChatSteerUiRuntime({storage,current:()=>({identity,conversationKey:"workspace:conversation",canUseRun:()=>!state.away,
    captureContent:()=>{const at=state.revision;return {revision:at,isContentCurrent:()=>state.revision===at}},
    readComposer:()=>({agentPrompt:state.body,localEntries:[]}),project:(entry:any)=>{state.projected.push(entry.id)},
    changePrompt:(message:string)=>{state.body=message;state.changes.push(message)},
    keepUnconfirmed:(attempt:any)=>{state.unconfirmed.push(attempt.messageId)},
    rememberPending:(attempt:any)=>{state.remembered.push(attempt.messageId)},forgetPending:(attempt:any)=>{state.forgotten.push(attempt.messageId)},onUnknown:()=>{state.notices++},
  }),fetchImpl:(async (_url:any,options:any)=>{const input=JSON.parse(options.body);state.requests.push(input);
    await beforeReply?.()
    if(!accepted||(accepted==="away"&&input.action==="reconcile"))return Response.json({ok:false},{status:503});
    // The person went to another pane while the answer was on its way: it arrives for a conversation not shown.
    if(accepted==="away")state.away=true;
    const scope={tenantId:"tenant",userId:"owner",workspaceId:"workspace",conversationId:"conversation",runId:"run_original",intentId:input.messageId};
    return Response.json({ok:true,receipt:SteerReceiptSchema.parse({format:"codevalanche.steer_receipt.v1",scope,key:steerIntentKey(scope),bodySha256:steerBodyHash(input.message),message:input.message,materials:[],attemptId:randomUUID(),phase:"accepted",createdAt:"2026-11-12T20:00:00.000Z",native:{harnessId:"codex",acceptedAt:"2026-11-12T20:00:01.000Z"},refusal:null,projection:"complete"})});
  }) as typeof fetch})
  return {state,runtime}
}
async function oldUnknown(storage:any) {const old=windowState(storage,"original-content");assert.equal(await old.runtime.submit({runId:"run_original",messageId:"old-unknown",message:"Original unresolved words"}),"indeterminate");old.runtime.dispose()}

test("a durable unknown stays recoverable without refilling after a later submission or clear",async()=>{
  const storage=await durableStorage();await oldUnknown(storage)
  identity.runId=null
  const after=windowState(storage,"later-submission-or-clear")
  await after.runtime.recover();after.runtime.dispose()
  assert.equal(after.state.body,"");assert.deepEqual(after.state.remembered,[])
  assert.ok(after.state.notices>0);assert.deepEqual(after.state.requests.map(v=>v.action),["reconcile"])
  const page=await storage.page(JSON.stringify(["authority","tenant","owner","workspace","conversation"]))
  assert.equal(page.records.length,1);assert.equal(page.records[0].phase,"unknown");assert.equal(page.records[0].message,"Original unresolved words")
  identity.runId="run_original"
})
test("recovery cannot consume or rebind a newer draft with identical words",async()=>{
  const storage=await durableStorage();await oldUnknown(storage)
  const waiting=windowState(storage,"newer-identical-draft","Original unresolved words")
  await waiting.runtime.recover();waiting.runtime.dispose();assert.deepEqual(waiting.state.remembered,[])
  const accepted=windowState(storage,"newer-identical-draft","Original unresolved words",true)
  await accepted.runtime.recover();accepted.runtime.dispose()
  assert.equal(accepted.state.body,"Original unresolved words");assert.deepEqual(accepted.state.changes,[])
  assert.deepEqual(accepted.state.requests.map(v=>v.action),["reconcile"])
})
// Owner, Windows 1.1.80: a steer sent from an emptied box (B2) was delivered, then came back into that box on
// the return to the conversation, because its record was taken from the emptied box's own content epoch.
test("a sent but unverified message keeps its own row after reopen and never refills the box it left",async()=>{
  identity.runId="run_original";const storage=await durableStorage();await oldUnknown(storage)
  const after=windowState(storage,"original-content");await after.runtime.recover();after.runtime.dispose()
  assert.equal(after.state.body,"");assert.deepEqual(after.state.changes,[]);assert.deepEqual(after.state.remembered,[])
  assert.deepEqual(after.state.projected,["desktop-run-steer:run_original:old-unknown"])
  assert.deepEqual(after.state.unconfirmed,["old-unknown"],"its row says not confirmed, with Send again under the same identity")
  assert.equal(after.state.notices,1);assert.deepEqual(after.state.requests.map(v=>v.action),["reconcile"])
})
test("a steer that never left this tab gives its words back to the box it left",async()=>{
  identity.runId="run_original";const storage=await durableStorage()
  // The window stopped between keeping the intent and claiming its send: nothing reached the agent.
  let changes=0
  const dying={...storage,async change(key:string,update:(current:any)=>any){if(++changes>1)throw Error("window closed");return storage.change(key,update)}}
  const before=windowState(dying,"original-content")
  assert.equal(await before.runtime.submit({runId:"run_original",messageId:"never-sent",message:"Words that never left"}),"indeterminate");before.runtime.dispose()
  assert.equal(before.state.requests.length,0)
  const after=windowState(storage,"original-content");await after.runtime.recover();after.runtime.dispose()
  assert.equal(after.state.body,"Words that never left");assert.deepEqual(after.state.remembered,["never-sent"])
  assert.deepEqual(after.state.unconfirmed,[]);assert.deepEqual(after.state.requests,[])
})
test("a steer this tab holds a receipt for stays out of the box when a later lookup cannot answer",async()=>{
  identity.runId="run_original";const storage=await durableStorage()
  const before=windowState(storage,"original-content",undefined,"away")
  assert.equal(await before.runtime.submit({runId:"run_original",messageId:"delivered-away",message:"Delivered while away"}),"delivered");before.runtime.dispose()
  const page=await storage.page(JSON.stringify(["authority","tenant","owner","workspace","conversation"]))
  assert.deepEqual(page.records.map((row:any)=>row.phase),["accepted"],"accepted while away, not consumed")
  const after=windowState(storage,"original-content",undefined,"away");await after.runtime.recover();after.runtime.dispose()
  assert.deepEqual(after.state.requests.map(v=>v.action),["reconcile"])
  assert.equal(after.state.body,"");assert.deepEqual(after.state.changes,[]);assert.equal(after.state.notices,0)
  assert.deepEqual(after.state.unconfirmed,[]);assert.deepEqual(after.state.forgotten,["delivered-away"])
})

test("a lookup failure does not revive an intent closed by another window", async () => {
  for (const phase of ["refused", "withdrawn"]) {
    const storage = await durableStorage()
    await oldUnknown(storage)
    const page = await storage.page(JSON.stringify(["authority", "tenant", "owner", "workspace", "conversation"]))
    const [record] = page.records
    const after = windowState(storage, "newer-draft", "Still writing", false, async () => {
      await storage.change(record.key, current => ({ ...current, phase }))
    })
    await after.runtime.recover()
    after.runtime.dispose()
    assert.deepEqual(after.state.requests.map(request => request.action), ["reconcile"])
    assert.deepEqual(after.state.projected, [], phase)
    assert.deepEqual(after.state.unconfirmed, [], phase)
    assert.deepEqual(after.state.forgotten, [record.identity.intentId], phase)
    assert.equal(after.state.notices, 0, phase)
    assert.equal(after.state.body, "Still writing", phase)
  }
})
