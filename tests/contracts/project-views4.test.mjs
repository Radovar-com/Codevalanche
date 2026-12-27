import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import test from "node:test"
import {fetchCodevalancheStudioProjectsView as fetchView} from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import {readProjectView} from "../../lib/generated/contracts/workspace-routes/project-views.ts"
import {projectViewsOutput, renderProjectViews} from "../../scripts/contracts/generate-project-views.mjs"

const query = { conversationId: "chat" }
const envelope = view => ({ok:true, view})
const accept = (name, view, scope={}) => readProjectView(envelope(view), "w", name, scope)
function refuses(name, view, changes, scope={}) {
  for (const change of changes) {
    assert.equal(accept(name, {...view,...change}, scope), undefined, JSON.stringify(change))
  }
}

const root = "/api/codevalanche/workspaces/w/chat-attachments/"
const produced = path => ({kind:"file", id:"file:"+path, label:"a", path, updatedAt:"", href:root+"produced?path="+encodeURIComponent(path)})
const generated = key => ({kind:"file", id:"file:"+key, label:"b", updatedAt:"", href:root+"generated?id="+key})
const review = number => ({kind:"pull_request", number, repository:"Org/Project", id:"pr:org/project#"+number,
  state:null, title:null, branch:null, updatedAt:"", url:"https://github.com/org/project/pull/"+number})
const links = (...items) => ({...query, items})

test("project links retain valid siblings across file and PR rows, including unresolved reviews", () => {
  const valid = [review(1), produced("dir/🐾 space.md"), generated("a".repeat(64))]
  const mixed = links(null, valid[0], {...valid[1], href:"other"}, valid[1], false, valid[2])
  assert.deepEqual(accept("links", mixed, query), links(...valid))
  assert.deepEqual(accept("links", links(), query), links())
  for (const state of ["open","draft","closed","merged"]) assert.equal(accept("links", links({...review(1),state}), query).items[0].state,state)
})
test("project links bind each file to its path or generated image and its workspace", () => {
  const file = produced("dir/readme")
  for (const row of [{...file,href:file.href.replace("/w/","/x/")}, {...file,id:"file:wrong"}, {...file,label:false},
    ...["/abs","./a","dir\\..\\x","C:\\dir","a//b","a\0b","🐾".repeat(257)].map(produced),
    generated("a".repeat(63)), generated("A".repeat(64)), generated("h".repeat(64))]) {
    assert.equal(accept("links",links(row),query),undefined)
  }
  assert.ok(accept("links",links(produced("🐾".repeat(256))),query))
  assert.equal(accept("links",links(file,file),query),undefined)
})
test("project links reject wrong review identity, invalid PR numbers and ambiguous repository names", () => {
  for (const row of [review(0),review(1.5),review(1e10),{...review(1),id:"pr:org/project#2"},
    {...review(1),url:review(2).url},{...review(1),url:"https://other.invalid/org/project/pull/1"},
    {...review(1),state:"ready"},{...review(1),title:42},{...review(1),branch:[]},
    {...review(1),repository:"Org/ProjecK",id:"pr:org/projeck#1",url:"https://github.com/org/projeck/pull/1"}]) {
    assert.equal(accept("links",links(row),query),undefined)
  }
  assert.ok(accept("links",links(review(9999999999)),query))
})
test("project links cap PRs independently of files and count the conversation in UTF-8 bytes", () => {
  const rows = Array.from({length:12},(_,i)=>review(i+1))
  assert.ok(accept("links",links(...rows,produced("file")),query))
  assert.equal(accept("links",links(...rows,review(13)),query),undefined)
  const exact = {conversationId:"🐾".repeat(64)}
  const over = {conversationId:exact.conversationId+"a"}
  assert.ok(accept("links",{...exact,items:[]},exact))
  assert.equal(accept("links",{...over,items:[]},over),undefined)
  assert.equal(accept("links",links(),{}),undefined)
  assert.equal(accept("links",links(),{conversationId:"different"}),undefined)
})

const earlier = {agentId:"worker",conversationId:"thread",title:"Sample"}
const part = {kind:"index",version:"v",bytes:12,limit:null,included:1,total:3,cut:false,omitted:["A"],withheld:1,withheldShown:["B"]}
const start = {text:"start",parts:[part],older:["rules"],documents:["notes.md"],earlier:[{...earlier,working:false}]}
test("project start preserves old receipts, unknown parts and absent working flags", () => {
  const old = {text:null,parts:null,older:null,folders:null,atMs:null,bytes:null,
    model:{requested:"a",source:null,effort:"b",confirmed:null}}
  assert.deepEqual(accept("start",old),old)
  assert.deepEqual(accept("start",{...start,earlier:[earlier]}),start)
  assert.ok(accept("start",{text:"",parts:["instructions","rules","index","log"].map(kind=>({...part,kind,withheld:undefined,withheldShown:undefined}))}))
})
test("project start checks withheld and omitted entries independently of historical byte limits", () => {
  const excerpts=Array(20).fill("a")
  const full={...part,total:21,omitted:excerpts,withheld:0,withheldShown:[],limit:500}
  assert.ok(accept("start",{...start,parts:[full]}))
  refuses("start",start,[{parts:[part,part]},{parts:[{...full,total:22,omitted:[...excerpts,"a"]}]},
    ...[{included:4},{bytes:-1},{limit:"1"},{kind:"other"},{cut:"false"},{version:null},{withheld:2},
      {omitted:[1]},{withheldShown:["a","b"]},{withheldShown:[false]}].map(change=>({parts:[{...part,...change}]}))])
})
test("project start checks document, assignment and earlier agent identities and typed flags", () => {
  refuses("start",start,[{working:"false"},{readOnly:"true"},{older:["log"]},{documents:[false]},{folders:[{}]},
    {assignmentId:"other"},{permission:1},{atMs:1.5},{earlier:[earlier,earlier]},{earlier:[{...earlier,known:"false"}]},
    {earlier:[{...earlier,working:1}]},{model:{requested:null,source:"other",effort:null,confirmed:null}}],{assignmentId:"worker"})
})

const totals = {totalTokens:null,inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null,cacheHitRate:null,newTokens:null}
const thread = {...totals,threadId:"a",conversationId:"thread",title:"A",modelLabel:null,modelId:null,coordinator:false,lastActivityAt:null,share:null}
const model = {modelId:null,modelLabel:null,totalTokens:42,regularInputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null,threadCount:1}
const usage = {...totals,runCount:1,unreportedRunCount:1,reported:false,cost:null,threads:[thread],models:[],coordinatorShare:null,codeChanges:null}
const reading = {connection:"local",window:"day",id:"local/day",usedPercent:99.5,windowMinutes:null}
const limit = {kind:"tokens",limit:50,since:0,window:null,used:60,percent:1.2}
test("project usage distinguishes unavailable counts, zeroes and an exceeded budget", () => {
  const page={...usage,shared:totals,unlisted:null,budget:limit,planPercent:{available:false,reason:"no_reading"},planReadings:[{...reading,stale:true}]}
  assert.deepEqual(accept("usage",page),page)
  assert.ok(accept("usage",{...usage,runCount:0,unreportedRunCount:0,threads:[],totalTokens:0,budget:null}))
  assert.ok(accept("usage",{...usage,reported:true,totalTokens:42,unreportedRunCount:0,models:[model]}))
})
test("project usage validates request counts, token sums and shares", () => {
  refuses("usage",usage,[{runCount:0},{totalTokens:2**53},{newTokens:1.1},{coordinatorShare:10},{verificationShare:-1},
    {shared:{...totals,inputTokens:-1}},{unlisted:{...totals,cacheHitRate:"0"}},{cost:0},{runningTurnCounted:0},
    {requestKnown:"false"},{codeChanges:{additions:0,deletions:false}},{wholeCountedTurns:-1}])
})
test("project usage validates nested thread flags, shares and per-model units", () => {
  refuses("usage",usage,[{threads:[thread,thread]},{models:[model,model]},
    ...[{coordinator:"false"},{runningTurn:1},{modelIds:[false]},{share:1.01},{threadId:""},{verifier:0}].map(change=>({threads:[{...thread,...change}]})),
    ...[{totalTokens:null},{regularInputTokens:-1},{threadCount:1.1},{modelId:{}}].map(change=>({models:[{...model,...change}]}))])
})
test("project usage separates percent limits from token amounts and fractional consumption", () => {
  const plan={...limit,kind:"planPercent",window:reading.id,limit:10,used:12.5,percent:1.25}
  assert.ok(accept("usage",{...usage,budget:plan,planPercent:{available:true,windows:[reading]}}))
  refuses("usage",usage,[{...plan,limit:101},{...plan,window:null},{...limit,used:1.25},{...limit,window:reading.id},
    {...limit,limit:0},{...limit,estimatedRuns:"1"},{...limit,percent:-1},{...limit,kind:"other"}].map(budget=>({budget})))
})
test("project usage checks reading identity, freshness and percentage scale", () => {
  refuses("usage",usage,[{planPercent:{available:true,windows:[]}},{planPercent:{available:false}},
    {planPercent:{available:true,windows:[{...reading,usedPercent:101}]}},{planReadings:[reading]},
    ...[{id:"elsewhere/day"},{usedPercent:-1},{stale:"false"},{windowMinutes:-1}].map(change=>({planReadings:[{...reading,stale:true,...change}]}))])
})

const row={why:"owner",atMs:10,newTokens:null}
const turns={turns:[row],total:2,used:totals,share:null,projectNewTokens:0,runCount:1,reportedRunCount:0}
const context={used:50,window:100,percent:50,at:null}
test("project turns keep missing and null outcomes distinct across partial histories", () => {
  const page={...turns,turns:[row,{...row,why:null,end:null,answered:false,files:null}],context}
  assert.deepEqual(accept("turns",page),page)
  assert.ok(accept("turns",{...turns,turns:[]}))
  for (const end of ["finished","interrupted","stopped","failed"]) {
    assert.ok(accept("turns",{...turns,turns:[{...row,end,same:true,files:0,endedAtMs:12}]}))
  }
})
test("project turns enforce outcome vocabulary, flags and file counts", () => {
  refuses("turns",turns,[{end:"other"},{newTokens:1.5},{atMs:"1"},{updates:-1},{same:true,files:1},
    {files:0,same:"false"},{answered:"false"},{why:[]},{endedAtMs:-1}].map(change=>({turns:[{...row,...change}]})))
})
test("project turns distinguish total history, counted runs and the 30 rows shown", () => {
  assert.ok(accept("turns",{...turns,total:100,turns:Array(30).fill(row)}))
  refuses("turns",turns,[{total:100,turns:Array(31).fill(row)},{total:0},{runCount:3},{reportedRunCount:2},
    {used:{...totals,turns:-1}},{share:10},{projectNewTokens:2**53}])
})
test("project turns use percent units for context occupancy and positive window sizes", () => {
  assert.ok(accept("turns",{...turns,context:{...context,used:200,percent:100}}))
  refuses("turns",turns,[{percent:101},{percent:-0.5},{used:0.1},{window:0},{at:1}].map(change=>({context:{...context,...change}})))
})

for (const [view, valid, invalid, scope] of [
  ["links",links(review(1)),links({kind:"file",href:"other"}),query],
  ["start",start,{...start,readOnly:"false"},{assignmentId:"worker"}],
  ["turns",turns,{...turns,runCount:0,reportedRunCount:1},{assignmentId:"worker"}],
  ["usage",usage,{...usage,threads:[{...thread,coordinator:"false"}]},{}],
]) test("project settings fetch rejects malformed nested "+view+" data after a valid response", async t => {
  let payload = envelope(valid)
  t.mock.method(globalThis,"fetch",async()=>Response.json(payload))
  assert.deepEqual(await fetchView("w",view,scope),valid)
  payload = envelope(invalid)
  await assert.rejects(fetchView("w",view,scope))
  payload = {...envelope(valid),error:"failed"}
  await assert.rejects(fetchView("w",view,scope))
})

const read = file => readFileSync(new URL("../../"+file,import.meta.url),"utf8").replaceAll("\r","")
const mission = "desktop/native/rust/codevalanche-missions/src/"
const route = "desktop/src-tauri/src/native_route_extensions/missions"
function mutate(owner,before,after) {
  const name = owner.includes(".rs") ? owner : mission+owner+".rs"
  const source = read(name)
  assert.ok(source.includes(before),owner+" needs "+before)
  return () => renderProjectViews(file => file === name ? source.replace(before,after) : read(file))
}
test("four project views reproduce the checked-in native projection",()=>{
  assert.equal(renderProjectViews(read),read(projectViewsOutput))
})

for (const [owner,before] of [
  [route+".rs",'teamwork::read(&missions, workspace, name'],
  [route+"_teamwork.rs",'view["planReadings"] = budget["planReadings"].clone()'],
  ["links",'mentions.truncate(MENTIONS)'],
  ["links",'"href": href'],
  ["links",'"state": state.unwrap_or(Value::Null)'],
  ["links",'Some("open"), true'],
  ["desktop/native/rust/codevalanche-github/src/model.rs",'("MERGED", "merged")'],
  ["start_memory",'"withheldShown": p.withheld_shown'],
  ["start_memory",'"known": older.is_some()'],
  ["start_memory",'"documents": documents'],
  ["start_memory",'"readOnly": verifier.is_some_and'],
  ["start_memory",'"source": source, "effort"'],
  ["text/memory",'pub included: usize'],
  ["text/memory",'index.total + withheld.len()'],
  ["usage_scope",'turns.len().saturating_sub(TURNS_SHOWN)'],
  ["usage_scope",'row["end"] = json!(end.map(TurnEnd::as_str))'],
  ["usage_scope",'"same": files == Some(0)'],
  ["usage_scope",'"reportedRunCount": ended.iter()'],
  ["usage_scope",'"percent": context["percentUsed"]'],
  ["usage_scope",'view["requestKnown"] = json!(request.is_some())'],
  ["context_use", "if window == 0"],
  ["context_use", "u128::from(used) * 1000"],
  ["context_use", "divisor / 2) / divisor"],
  ["context_use", "tenths.min(1000) as f64 / 10.0"],
  ["turns",'TurnEnd::Interrupted => "interrupted"'],
  ["usage",'"regularInputTokens": regular'],
  ["usage",'"coordinatorShare": if grand > 0'],
  ["usage",'"wholeCountedTurns": records.iter()'],
  ["usage",'"runningTurnCounted": !live'],
  ["usage",'"cacheHitRate": rate'],
  ["budget",'Some("tokens") => ("tokens", None)'],
  ["budget",'"limit": budget.amount'],
  ["budget",'None => json!({"available": true, "windows": windows})'],
  ["budget",'"windowMinutes": w["windowMinutes"].as_u64()'],
  ["budget",'line["estimatedRuns"] = json!'],
]) test("project view generator rejects "+owner+" drift at "+before,()=>{
  const changed=mutate(owner,before,"CHANGED")
  assert.throws(changed,/Project views:/u)
  if (owner === "context_use" && before.startsWith("tenths.min")) {
    for (const [part,replacement] of [
      ["if window == 0", "if window == 1"],
      ["u128::from(window)", "u128::from(used)"],
      ["u128::from(used) * 1000", "u128::from(used) * 999"],
      ["+ divisor / 2", "+ divisor / 3"],
      [") / divisor;", ") / 1000;"],
      ["tenths.min(1000)", "tenths.min(999)"],
      ["as f64 / 10.0", "as f64 / 100.0"],
    ]) assert.throws(mutate(owner,part,replacement),/Project views: context (percentage|units)/u,part)
  }
})

for (const [owner,before,after,projection] of [
  ["links","MENTIONS: usize = 12","MENTIONS: usize = 11",'"mentions": 11'],
  ["links","digits.len() > 10","digits.len() > 9",'"maxNumber": 999999999,'],
  ["links","value.len() <= 1024","value.len() <= 512",'"pathBytes": 512'],
  ["links","owner.len() > 39","owner.len() > 41",'"ownerChars": 41'],
  ["links","repo.len() > 100","repo.len() > 99",'"repoChars": 99'],
  ["text/memory","OMITTED_SHOWN: usize = 20","OMITTED_SHOWN: usize = 19",'"excerpts": 19'],
  ["usage_scope","TURNS_SHOWN: usize = 30","TURNS_SHOWN: usize = 29",'"rows": 29'],
  ["budget","used.min(100.0)","used.min(99.0)",'"windowPercent": 99'],
  ["budget","if limit > 100","if limit > 95",'"planLimit": 95'],
]) test("project view generator projects "+owner+" unit at "+before,()=>{
  const changed=mutate(owner,before,after)()
  assert.ok(changed.includes(projection),projection)
  assert.notEqual(changed,read(projectViewsOutput))
})

const badPart = { ...part, kind: "log", included: 4 }
const badThread = { ...thread, threadId: "b", conversationId: "x", coordinator: "false" }
const badTurn = { ...row, end: "impossible" }
const mixedStart = { ...start, parts: [badPart, part], earlier: [null, earlier] }
const mixedUsage = { ...usage, threads: [badThread, thread], models: [model, { ...model, modelId: "x", totalTokens: null }] }
const mixedTurns = { ...turns, total: 10, turns: [badTurn, row, { ...row, atMs: null, end: null }] }

for (const [view, page, expected] of [
  ["start", mixedStart, { ...start, partialRows: ["parts", "earlier"] }],
  ["usage", mixedUsage, { ...usage, models: [model], partialRows: ["threads", "models"] }],
  ["turns", mixedTurns, { ...turns, total: 10, turns: mixedTurns.turns.slice(1), partialRows: ["turns"] }],
]) test("project "+view+" preserves valid rows, order and native totals through a mixed response", async t => {
  const snapshot = structuredClone(page)
  let response = { ...page, partialRows: [] }
  t.mock.method(globalThis, "fetch", async () => Response.json(envelope(response)))
  assert.deepEqual(await fetchView("w", view), expected)
  assert.deepEqual(accept(view, page), expected)
  assert.deepEqual(page, snapshot)
  response = { ...expected, partialRows: ["forged"] }
  const clean = await fetchView("w", view)
  assert.equal(Object.hasOwn(clean, "partialRows"), false)
})
test("project start retains valid earlier members, file names and changed sections", () => {
  const answer = accept("start", { ...start, earlier: [earlier, { ...earlier, agentId:"other", working:"false" }],
    older:["rules","unrecognized"], documents:[false,"notes.md"], folders:["one",{}, "two"] })
  assert.deepEqual(answer.earlier, start.earlier)
  assert.deepEqual(answer.older, start.older)
  assert.deepEqual(answer.documents, start.documents)
  assert.deepEqual(answer.folders, ["one","two"])
  assert.deepEqual(answer.partialRows.sort(), ["documents","earlier","folders","older"])
})
test("project usage retains good readings and budget windows without converting unknown tokens to zero", () => {
  const invalid = { ...reading, id:"local/month", window:"month", usedPercent:101 }
  const fresh = { ...reading, stale:false }
  const page = { ...usage, planReadings:[{...invalid,stale:false},fresh], planPercent:{available:true,windows:[reading,invalid]} }
  const value = accept("usage", page)
  assert.deepEqual(value.planReadings,[fresh])
  assert.deepEqual(value.planPercent,{available:true,windows:[reading]})
  assert.deepEqual(value.partialRows.sort(),["planReadings","windows"])
  assert.equal(value.totalTokens,null)
})
test("project turns skip invalid display dates and keep old rows without outcomes", () => {
  const valid = { ...row, atMs:8_640_000_000_000_000 }
  const value = accept("turns",{ ...turns,turns:[valid,{...row,atMs:valid.atMs+1}] })
  assert.deepEqual(value.turns,[valid])
  assert.deepEqual(value.partialRows,["turns"])
  assert.equal(accept("start",{ ...start,atMs:valid.atMs+1 }), undefined)
})
test("partial project views do not bypass assignment, workspace or conversation checks", () => {
  const scope = { assignmentId:"mine", conversationId:"chat" }
  for (const [view,page] of [["start",mixedStart],["usage",mixedUsage],["turns",mixedTurns]]) {
    refuses(view,page,[{workspaceId:"different"},{assignmentId:"other"},{conversationId:"other"}],scope)
    assert.equal(readProjectView({...envelope(page),workspaceId:"other"},"w",view,scope),undefined)
    assert.equal(readProjectView({...envelope(page),error:"failed"},"w",view,scope),undefined)
  }
})
test("mixed start still refuses duplicate identities or too many original sections", () => {
  refuses("start",mixedStart,[{parts:[part,{...part,bytes:-1}]},{parts:[part,null,null,null,null]},
    {earlier:[earlier,{...earlier,title:0}]},{text:0},{readOnly:"false"},{permission:0}])
})
test("mixed usage retains hard failures on conflicting identities and invalid global numbers", () => {
  const window = {...reading,stale:false}
  refuses("usage",mixedUsage,[{threads:[thread,{...thread,coordinator:"false"}]},
    {threads:[{...thread,coordinator:true},{...badThread,coordinator:true,title:null}]},
    {models:[model,{...model,threadCount:-1}]},{planReadings:[window,{...window,id:"other/day"}]},
    {planPercent:{available:true,windows:[reading,{...reading,id:"other/day"}]}},
    {runCount:0},{coordinatorShare:-1},{budget:{...limit,percent:-1}},{codeChanges:{additions:1}}])
})
test("mixed turns refuse invalid original page sizes, run coverage or context", () => {
  refuses("turns",mixedTurns,[{total:2},{total:60,turns:[badTurn,...Array(30).fill(row)]},
    {reportedRunCount:2},{share:2},{context:{...context,percent:101}},{used:{...totals,newTokens:false}}])
})
test("no nonempty project list can become empty by dropping every row", () => {
  refuses("start",mixedStart,[{parts:[badPart]},{earlier:[null]},{documents:[false]}])
  refuses("usage",mixedUsage,[{threads:[badThread]},{models:[null]},{planReadings:[{}]},
    {planPercent:{available:true,windows:[{}]}}])
  refuses("turns",mixedTurns,[{turns:[badTurn]}])
})

const screen = name => read("app/studio/_components/CodevalancheStudio"+name+".tsx")
for (const name of ["StartMemory","SendMemory","ProjectsUsage","ThreadUsage"]) {
  test("the "+name+" surface marks incomplete project data with the existing localized status", () => {
    assert.match(screen(name), /data\??\.partialRows \? <p role="status">\{t\("studio\.remaining\.partial"\)\}<\/p>/u)
  })
}
test("a partial project selection cannot suggest an automatic recipient list or replace budget windows", () => {
  const send=screen("SendMemory"), used=screen("ProjectsUsage")
  assert.ok(send.includes("const canGet = data?.partialRows ? [] : earlier.filter"))
  assert.ok(send.includes('if (work === "busy" || data?.partialRows) return'))
  assert.ok(send.includes("!rows.length && !failed && !data?.partialRows"))
  assert.ok(used.includes('data.partialRows?.includes("windows") && data.planPercent?.available ?'))
  assert.ok(used.includes('data.planPercent.windows.map(item =>'))
  assert.ok(used.includes(': data.planPercent ? <ProjectSettingsBudget'))
})
test("partial project subtotals are unknown, copied text is marked and history does not claim the latest rows", () => {
  const used=screen("ProjectsUsage")
  assert.ok(used.includes('data.partialRows?.includes("threads") ? unknown : String(threads.length)'))
  assert.ok(used.includes("modelsPartial ? null : sumPart(data.models, part)"))
  assert.ok(used.includes("!modelsPartial ? <SegmentedProgress"))
  assert.ok(used.includes('usageAsText({ title: [t("studio.projects.usage.thisProject"), data.partialRows && t("studio.remaining.partial")]'))
  assert.ok(!used.includes("sumPart(data.models, part.key)"))
  assert.ok(screen("ThreadUsage").includes("!data.partialRows && data.total > data.turns.length"))
})
