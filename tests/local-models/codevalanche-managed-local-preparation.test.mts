import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import { createManagedLocalPreparation, measureManagedLocalGitInventory, opaqueLocalCorrelationId } from "../../lib/desktop/local-models/codexCliManagedLocalPreparation.ts"
import { managedLocalInstanceMatches, readManagedLocalInstanceBinding } from "../../lib/desktop/local-models/codexCliManagedLocalInstance.ts"
import { normalizeCodevalancheDesktopLocalAiRuntimeState } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import { publishManagedLocalConfig } from "../../lib/desktop/local-models/codexCliManagedLocalConfig.ts"
import { buildCodevalancheCodexLocalEngineConfigToml } from "../../lib/desktop/local-models/codexCliLocalEngineHome.ts"
import { prepareCodevalancheDesktopPluginLaunchArgs } from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import { CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT, normalizeCodevalancheDesktopPluginRegistryDocument, type CodevalancheDesktopPluginPolicyRefusal } from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { resolveCodevalancheRunTraceLogPath } from "../../lib/desktop/codevalancheDesktopRunTrace.ts"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

const planVersion = "a".repeat(64)
const snapshot = (extra = {}) => normalizeCodevalancheDesktopLocalAiRuntimeState({ status: "ready", modelReady: true,
  tag: "fixture", generation: 3, modelGeneration: 8, contextWindowTokens: 32768, planVersion, ...extra }, true)
const binding = readManagedLocalInstanceBinding(snapshot())!
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }

test("managed preparation retains one round claim until its owner disposes the run", async () => {
  let acquires = 0, releases = 0
  const prep = createManagedLocalPreparation({ runId: "fixture-owned-round", modelId: "local:fixture", modelTag: "fixture", modelLabel: "Fixture",
    signal: new AbortController().signal, onLoading: () => {}, trace: () => {},
    wait: async () => ({ ok: true, contextWindowTokens: 32768, instanceBinding: binding }),
    roundLeaseTransport: { acquire: async (input: { bindingHeader: string; roundId: string }) => {
      acquires++; assert.equal(input.bindingHeader, JSON.stringify(binding)); assert.equal(input.roundId, opaqueLocalCorrelationId("fixture-owned-round")); return { token: "fixture-token", binding }
    }, release: async () => { releases++ } },
  } as Parameters<typeof createManagedLocalPreparation>[0])
  await prep.modelReady
  assert.equal(acquires, 1)
  assert.equal(releases, 0)
  await prep.dispose(); await prep.dispose()
  assert.equal(releases, 1)
})

test("MXT11 Projects preparation passes its stable operation acquisition ID through the existing lease owner", async () => {
  const acquisitionId = "12345678-1234-5678-9234-123456789abc"
  const observed: { action: string; acquisitionId: string }[] = []
  const prep = createManagedLocalPreparation({ runId: "projects-native-round", acquisitionId, modelId: "local:fixture", modelTag: "fixture", modelLabel: "Fixture",
    signal: new AbortController().signal, onLoading() {}, trace() {},
    wait: async () => ({ ok: true, contextWindowTokens: 32768, instanceBinding: binding }),
    roundLeaseTransport: {
      acquire: async input => { observed.push({ action: "acquire", acquisitionId: input.acquisitionId }); return { token: "fixture-token", binding } },
      release: async input => { observed.push({ action: "release", acquisitionId: input.acquisitionId }) },
    },
  })
  await prep.modelReady
  await prep.dispose(); await prep.dispose()
  assert.deepEqual(observed, [{ action: "acquire", acquisitionId }, { action: "release", acquisitionId }])
})

test("instance identity rejects Stop, idle, model switch, reload, engine restart, config and receipt refresh", () => {
  assert.ok(managedLocalInstanceMatches(binding, snapshot(), "fixture"))
  for (const change of [{status:"installed_stopped",modelReady:false},{tag:"other"},{modelGeneration:9},{generation:4},
    {contextWindowTokens:16384},{planVersion:"b".repeat(64)},{planVersion:null}]) {
    assert.equal(managedLocalInstanceMatches(binding, snapshot(change), "fixture"), false, JSON.stringify(change))
  }
  assert.equal(readManagedLocalInstanceBinding(normalizeCodevalancheDesktopLocalAiRuntimeState(snapshot(), false)), null)
})

test("parallel readiness and baseline retain barriers and share opaque run/turn/plan correlation", async () => {
  const loading = deferred<any>(), baseline = deferred<void>()
  let clock = 100, readyStarted = false, baselineStarted = false
  const rows: {step:string; fields:Record<string,unknown>}[] = []
  const prep = createManagedLocalPreparation({ runId:"private-run", modelId:"local:fixture", modelTag:"fixture", modelLabel:"Fixture",
    signal:new AbortController().signal, now:()=>clock, admissionStartedAt:90, trace:(step,fields)=>rows.push({step,fields}), onLoading:()=>{},
    wait:async input=>{ readyStarted=true; input.onProgress?.({ operationId:"fixture", modelId:"fixture", modelTag:"fixture", phase:"loading", engineGeneration:3, observedStatus:"starting", observedTag:"fixture", statusRead:"answered", elapsedMs:0 }); return loading.promise },
    deps:{readRuntimeState:async()=>snapshot()} })
  const pending = prep.measure("workspace_baseline", async()=>{baselineStarted=true; await measureManagedLocalGitInventory("diff",()=>baseline.promise)})
  assert.ok(readyStarted && baselineStarted)
  clock=130; loading.resolve({ok:true,contextWindowTokens:32768,instanceBinding:binding}); await prep.modelReady
  clock=150; baseline.resolve(); await pending; await prep.assertCurrent()
  prep.mark("spawn","start"); clock=155; prep.mark("spawn","end")
  prep.observe("turn/started", {turn:{id:"private-turn"}})
  prep.observe("item/started", {turnId:"private-turn",item:{id:"private-item",type:"contextCompaction"}})
  clock=175; prep.observe("item/completed", {turnId:"private-turn",item:{id:"private-item",type:"contextCompaction"}})
  prep.firstToken(); clock=180; prep.observe("item/agentMessage/delta",{turnId:"private-turn",delta:"NEVER LOG THIS"})
  prep.dispose()
  const visible=rows.find(row=>row.step==="local_preparation.first_visible_word.event")!
  assert.equal(visible.fields.sinceRunEnterMs,90)
  assert.equal(visible.fields.turnId,opaqueLocalCorrelationId("private-turn"))
  assert.equal(visible.fields.planId,planVersion)
  // S12: the facade's opaque id rides beside the raw-run-id row key, never instead of it.
  assert.equal(visible.fields.localRunId,opaqueLocalCorrelationId("private-run"))
  assert.equal("runId" in visible.fields,false)
  assert.ok(rows.some(row=>row.step==="local_preparation.git_inventory_diff.end"))
  assert.ok(rows.some(row=>row.fields.purpose==="native_compaction"))
  assert.ok(rows.some(row=>row.step==="local_preparation.model_load.end" && row.fields.cold===true))
  assert.doesNotMatch(JSON.stringify(rows),/private-run|private-turn|private-item|NEVER LOG THIS/)
})

test("Stop wins over a stuck model read and baseline; release does not stop the shared engine", async () => {
  const stop = new AbortController(), stuck = deferred<any>()
  const prep=createManagedLocalPreparation({runId:"stop",modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:stop.signal,onLoading:()=>{},trace:()=>{},wait:async()=>stuck.promise})
  const wait=prep.measure("workspace_baseline",()=>stuck.promise)
  stop.abort(new Error("stopped"))
  await assert.rejects(prep.modelReady,/stopped/); await assert.rejects(wait,/stopped/)
  prep.dispose(); stuck.resolve({ok:true,instanceBinding:binding})
})

test("an app-requested cold load is timed even when the native lifecycle call returns only at ready", async () => {
  const rows:any[]=[]
  const prep=createManagedLocalPreparation({runId:"cold",modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},trace:(step,fields)=>rows.push({step,...fields}),
    deps:{readRuntimeState:async()=>snapshot({status:"installed_stopped",modelReady:false}),startModel:async()=>({ok:true,status:200,action:"start_model",modelId:"fixture",message:"ready",runtime:snapshot()}) as any}})
  const result=await prep.modelReady
  assert.equal(result.ok,true)
  assert.ok(rows.some(row=>row.step==="local_preparation.model_load.start" && row.authority==="native_load_requested"))
  assert.ok(rows.some(row=>row.step==="local_preparation.model_load.end" && row.cold===true))
  prep.dispose()
})

test("two concurrent preparations stay independent and refuse a switched instance at the spawn barrier", async () => {
  let current=snapshot()
  const prepare=(id:string)=>createManagedLocalPreparation({runId:id,modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},trace:()=>{},
    wait:async()=>({ok:true,instanceBinding:binding}),deps:{readRuntimeState:async()=>current}})
  const first=prepare("one"),second=prepare("two")
  await Promise.all([first.modelReady,second.modelReady]); await Promise.all([first.assertCurrent(),second.assertCurrent()])
  first.dispose(); await second.assertCurrent()
  current=snapshot({modelGeneration:9})
  await assert.rejects(second.assertCurrent(),/instance_changed/); second.dispose()
})

test("an agent run's preparation is the requester that may replan a held model", async () => {
  let asked: boolean | undefined
  const prep=createManagedLocalPreparation({runId:"replan",modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},trace:()=>{},
    wait:async input=>{ asked=input.replanIfStale; return {ok:true} }})
  await prep.modelReady
  assert.equal(asked,true,"run-start is the safe boundary for a changed Default context")
  prep.dispose()
})

test("tool-less output stays unknown without an authoritative native compaction item", async () => {
  const rows:string[]=[]
  const prep=createManagedLocalPreparation({runId:"purpose",modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},trace:step=>rows.push(step),wait:async()=>({ok:true})})
  await prep.modelReady
  prep.observe("item/started",{item:{type:"reasoning"}}); prep.firstToken()
  assert.equal(rows.some(row=>row.includes("compaction")),false)
  prep.dispose()
})

test("child text and compaction never claim the root visible word or turn correlation", async () => {
  const rows: any[]=[]
  const prep=createManagedLocalPreparation({runId:"parent",modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},trace:(step,fields)=>rows.push({step,...fields}),wait:async()=>({ok:true})})
  await prep.modelReady
  prep.observe("turn/started",{threadId:"root",turn:{id:"root-turn"}},"root")
  prep.observe("turn/started",{threadId:"child",turn:{id:"child-turn"}},"root")
  prep.observe("item/started",{threadId:"child",turnId:"child-turn",item:{type:"contextCompaction"}},"root")
  prep.observe("item/agentMessage/delta",{thread:{id:"child"},turnId:"child-turn",delta:"child words"},"root")
  prep.observe("item/agentMessage/delta",{threadId:"root",turnId:"root-turn",delta:"root words"},"root")
  assert.equal(rows.filter(row=>row.step.includes("first_visible_word")).length,1)
  assert.equal(rows.find(row=>row.step.includes("first_visible_word")).turnId,opaqueLocalCorrelationId("root-turn"))
  assert.equal(rows.some(row=>row.step.includes("native_compaction")),false)
  prep.dispose()
})

test("immutable catalog pointer keeps concurrent writes, refresh and write failure coherent", async () => {
  const files=new Map<string,string>(), writes:string[]=[]
  let failConfig=false
  const home=path.resolve("scratchpad","lot-c-config-fixture")
  const configPath=path.join(home,"config.toml")
  const io={ read:async(file:string)=>files.get(file)??null, write:async(file:string,content:string)=>{
    if(file===configPath && failConfig) throw new Error("write failed")
    files.set(file,content); writes.push(file)
    const live=files.get(configPath)
    if(live) { const pair=JSON.parse(live); assert.equal(files.get(pair.path),pair.catalog) }
  }}
  const publish=(catalog:string)=>publishManagedLocalConfig({home,catalog,config:catalogPath=>JSON.stringify({path:catalogPath,catalog})},io)
  await Promise.all([publish("N"),publish("N+1")])
  const previous=files.get(configPath),count=writes.length
  await publish("N+1"); assert.equal(writes.length,count,"same config/token refresh is write-if-unchanged")
  failConfig=true; await assert.rejects(publish("N+2"),/write failed/)
  assert.equal(files.get(configPath),previous,"previous config and immutable catalog survive failure")
  failConfig=false; await publish("N+3"); assert.equal(JSON.parse(files.get(configPath)!).catalog,"N+3")
})

test("managed headers and qualified retries are opt-in; base config remains byte-identical", () => {
  const base={apiBaseUrl:"http://127.0.0.1:11540/v1",modelTag:"fixture",modelContextWindow:32768}
  const plain=buildCodevalancheCodexLocalEngineConfigToml(base)
  assert.doesNotMatch(plain,/Instance-Binding|Terminal-Contract|max_retries/)
  const managed=buildCodevalancheCodexLocalEngineConfigToml({...base,instanceBinding:binding,managedRunId:"a".repeat(64),managedTerminalContract:{codexVersion:"0.156.1",codexSha256:"b".repeat(64)}})
  assert.match(managed,/X-Codevalanche-Instance-Binding/); assert.match(managed,/stream_max_retries = 0/)
  // D9: only the stream is never retried; request retries keep the base behaviour.
  assert.doesNotMatch(managed,/request_max_retries/)
  assert.doesNotMatch(managed,new RegExp(planVersion))
})

test("static plugins refresh before credentials and reject authority changes before spawn", async () => {
  // S12: the snapshot read alongside model loading IS the launch's registry
  // read, and only the plugins this run launches (plus the policy verdict)
  // are its authority at the spawn barrier.
  const launched={id:"mcp:user:launched",kind:"mcp",name:"Launched",origin:"user",enabled:true,harnesses:["codex"],mcp:{type:"stdio",command:"C:\\tools\\launched.exe",args:[]}}
  const other={id:"mcp:user:other",kind:"mcp",name:"Other",origin:"user",enabled:true,harnesses:["claude-code"],mcp:{type:"stdio",command:"C:\\tools\\other.exe",args:[]}}
  const base=normalizeCodevalancheDesktopPluginRegistryDocument({format:CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,entries:[launched,other]})
  const edit=(id:string,change:Record<string,unknown>)=>({...base,entries:base.entries.map(entry=>entry.id===id?{...entry,...change}:entry)})
  let revision=1, reads=0, credentialsReadAt=0
  let current: {document:typeof base,policyRefusal:CodevalancheDesktopPluginPolicyRefusal|null}={document:base,policyRefusal:null}
  const readRegistry=async()=>{ reads++; return { ...current, exists:true, storePath:`fixture-${revision}` } }
  const finish=await prepareCodevalancheDesktopPluginLaunchArgs.prepareStatic({harness:"codex",workspaceId:"fixture"},readRegistry)
  revision=2
  const launch=await finish({harness:"codex",workspaceId:"fixture", resolveConnectorCredentials:async()=>{
    credentialsReadAt=revision; return {connected:0,needsSignIn:0,unavailable:0,headersByEntryId:{}}
  }} as any)
  assert.equal(credentialsReadAt,2)
  assert.equal(reads,1,"the static snapshot is used, not read and discarded")
  assert.deepEqual([...launch.plan.enabledEntryIds],["mcp:user:launched"])
  await launch.assertCurrent!()
  // Store metadata and a plugin this run does not launch are not its authority.
  revision=3; current={document:edit("mcp:user:other",{name:"Renamed",enabled:false}),policyRefusal:null}
  await launch.assertCurrent!()
  // A launched plugin's definition, this workspace's override of it, and the policy are.
  for (const changed of [
    {document:edit("mcp:user:launched",{enabled:false}),policyRefusal:null},
    {document:{...base,workspaceOverrides:{fixture:{"mcp:user:launched":false}}},policyRefusal:null},
    {document:base,policyRefusal:"plugin_policy_unauthorized" as const},
  ]) {
    current=changed
    await assert.rejects(launch.assertCurrent!(),/authority_changed/,JSON.stringify(changed).slice(0,120))
  }
  // Another workspace's override is not this run's authority either.
  current={document:{...base,workspaceOverrides:{elsewhere:{"mcp:user:launched":false}}},policyRefusal:null}
  await launch.assertCurrent!()
})

test("S5: catalog publication collects superseded catalogs, keeping the current and the previous one", async () => {
  const home=path.resolve("scratchpad","lot-c-gc-fixture")
  const files=new Map<string,string>(), removed:string[]=[]
  const bystanders=["config.toml.tmp","local-model-catalog.json","local-model-catalog-abc.json",`local-model-catalog-${"c".repeat(64)}.json.bak`,"notes.json"]
  for (const name of bystanders) files.set(path.join(home,name),"keep")
  let refuseRemove=false
  const io={ read:async(file:string)=>files.get(file)??null, write:async(file:string,content:string)=>{ files.set(file,content) },
    list:async(dir:string)=>[...files.keys()].filter(file=>path.dirname(file)===dir).map(file=>path.basename(file)),
    remove:async(file:string)=>{ if(refuseRemove) throw new Error("EBUSY"); removed.push(path.basename(file)); files.delete(file) } }
  const publish=(catalog:string)=>publishManagedLocalConfig({home,catalog,config:catalogPath=>`model_catalog_json = ${JSON.stringify(catalogPath)}\n`},io)
  const catalogs=()=>[...files.keys()].map(file=>path.basename(file)).filter(name=>/^local-model-catalog-[a-f0-9]{64}\.json$/u.test(name)).sort()
  const nameOf=(catalog:string)=>`local-model-catalog-${createHash("sha256").update(catalog).digest("hex")}.json`
  await publish("one"); await publish("two")
  assert.deepEqual(catalogs(),[nameOf("one"),nameOf("two")].sort())
  await publish("three")
  assert.deepEqual(catalogs(),[nameOf("two"),nameOf("three")].sort(),"current + previous only")
  assert.deepEqual(removed,[nameOf("one")])
  for (const name of bystanders) assert.equal(files.get(path.join(home,name)),"keep",`${name} is not this module's to collect`)
  // A catalog still held open elsewhere never fails the run; it goes next time.
  refuseRemove=true; await publish("four")
  assert.deepEqual(catalogs(),[nameOf("two"),nameOf("three"),nameOf("four")].sort())
  refuseRemove=false; await publish("five")
  assert.deepEqual(catalogs(),[nameOf("four"),nameOf("five")].sort())
})

test("S12: preparation rows join the run trace under the raw run id, with the facade's opaque id beside it", async () => {
  const logPath=resolveCodevalancheRunTraceLogPath()
  assert.ok(logPath,"the sandbox provides a user-data dir")
  const runId=`raw-run-${process.pid}-${Date.now()}`
  const prep=createManagedLocalPreparation({runId,modelId:"fixture",modelTag:"fixture",modelLabel:"Fixture",signal:new AbortController().signal,onLoading:()=>{},wait:async()=>({ok:true,instanceBinding:binding})})
  await prep.modelReady
  prep.mark("spawn","start"); prep.mark("spawn","end"); prep.dispose()
  const deadline=Date.now()+10_000
  let rows:Record<string,unknown>[]=[]
  while (Date.now()<deadline) {
    const text=await readFile(logPath!,"utf8").catch(()=>"")
    rows=text.split("\n").filter(Boolean).map(line=>JSON.parse(line) as Record<string,unknown>).filter(row=>row.runId===runId)
    if (rows.some(row=>row.step==="local_preparation.spawn.end")) break
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.ok(rows.some(row=>row.step==="local_preparation.spawn.end"),"the spawn span joined the raw run id's rows")
  for (const row of rows.filter(row=>String(row.step).startsWith("local_preparation."))) assert.equal(row.localRunId,opaqueLocalCorrelationId(runId))
})
