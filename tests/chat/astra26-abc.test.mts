import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("R01 keyboard: answer B while C finishes, return to A's second change and replace the original selection after a late read", async t => {
  // One composer is reused. Each file pane stays mounted. The fixture supplies
  // Next navigation, synthetic work and files, never a focus or scroll repair.
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "const router={push:href=>window.navigate(href)};exports.useRouter=()=>router",
      "mermaid": "exports.__esModule=true;exports.default={}",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioProjectTabBar as Tabs} from "@/app/studio/_components/CodevalancheStudioProjectTabBar"
      import {writeCodevalancheStudioNewBarEnabled,updateCodevalancheStudioProjectTabs} from "@/app/studio/_components/codevalancheStudioProjectTabsStore"
      import {CodevalancheStudioComposerTextarea as Editor} from "@/app/studio/_components/CodevalancheStudioComposerTextarea"
      import {buildStudioChatComposerDraft,readStoredComposerDraftState,writeStoredComposerDraftState} from "@/app/studio/_components/containers/studioComposerDraftStorage"
      import {CodevalancheStudioDiff as Diff} from "@/app/studio/_components/CodevalancheStudioDiff"
      import {ensureStudioEngineProject} from "@/app/studio/_components/codevalancheStudioEngineState"
      import {refreshCodevalancheRunningWork,readCurrentRunningWorkSnapshot} from "@/app/studio/_components/useCodevalancheRunningWork"
      import {windowRunState as replayCodevalancheAgentRunState} from "@/tests/_helpers/windowRunStates"

      const lab = window.lab = {posts:[], nav:[], reads:[], refresh:refreshCodevalancheRunningWork}
      const ts = new Date().toISOString()
      const subject = {tenantId:"lab",userId:"guest"}
      const projects = ["Atlas","Beacon","Cedar"].map((name,i)=>{
        const id="abc"[i]
        return {id,name,tenantId:"lab",ownerId:"guest",rootDir:"C:/lab/"+id,createdAt:ts,updatedAt:ts,
          ...(id==="c"?{coordinatorSummary:{coordinatorConversationId:"lead"}}:{})}
      })
      const file="src/styles.css"
      const colors={a:"navy",b:"blue",c:"teal"}
      const patch=id=>["--- a/"+file,"+++ b/"+file,"@@ -8,3 +8,3 @@"," .header {","-  color: grey;","+  color: "+colors[id]+";"," }",
        "@@ -512,3 +512,83 @@"," :root {","-  --accent: grey;","+  --accent: "+colors[id]+";",
        ...Array.from({length:80},(_,i)=>"+  --space-"+(i+1)+": "+(i+1)*2+"px;")," }"].join("\\n")
      const files=projects.map(p=>({...p,patch:patch(p.id)}))
      const read=id=>readStoredComposerDraftState(subject,id,"chat","rev")?.body??""
      function save(id,body){
        writeStoredComposerDraftState(subject,id,"chat",buildStudioChatComposerDraft({
          body,attachments:[],attachmentBatchId:"batch-"+id,workspaceRevision:"rev",modelId:"fixture",reasoningEffort:null,mode:"chat"
        }))
      }
      save("b","Review Beacon styles.")
      save("c","Review Cedar styles.")
      lab.drafts=()=>projects.map(p=>read(p.id))
      document.body.prepend(Object.assign(document.createElement("div"),{id:"codevalanche-studio-top-bar-slot"}))
      writeCodevalancheStudioNewBarEnabled(true)
      updateCodevalancheStudioProjectTabs(()=>({tabs:projects.map(p=>({workspaceId:p.id,conversationId:"chat",name:p.name})),closed:[],home:null}))
      if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")

      const ask={requestId:"rq_b",toolCallId:"tc_b",providerId:"external-agent",expiresAt:"2099-01-01T00:00:00.000Z",
        questions:[{id:"accent",prompt:"Which accent should I use in src/styles.css?",multiSelect:false,allowOther:false,
          options:[{id:"blue",label:"Blue"},{id:"red",label:"Red"}]}]}
      const approve={approvalId:"ap_b",scope:"terminal.exec",nativeRequest:{commandPreview:"npm test"}}
      function pending(conversationId,summary,kind,payload){
        const runId="run_b_"+conversationId
        const events=[["run.started",{prompt:summary,permissionSnapshot:[],workspace:{id:"b",conversationId}}],[kind,payload]]
          .map(([kind,payload],i)=>({id:runId+i,runId,seq:i+1,ts,payloadV:1,kind,payload}))
        return {events,row:{workspaceId:"b",conversationId,runId,summary,status:payload===ask?"waiting_user":"waiting_approval",
          liveness:"live",needsAttention:payload===ask?"question":"approval",attentionId:payload.requestId??payload.approvalId,
          cancelRequested:false,activeChildCount:0,childCount:0,lastSeq:2,origin:"conversation",lastTs:ts}}
      }
      const question=pending("chat","Design agent","user_question.requested",ask)
      const approval=pending("checks","Test agent","approval.requested",approve)
      const worker={workspaceId:"c",conversationId:"chat",runId:"run_c",summary:"Check src/styles.css",status:"running",needsAttention:null,
        liveness:"live",cancelRequested:false,activeChildCount:0,childCount:0,lastSeq:1,origin:"conversation",lastTs:ts}
      const pendingRuns=()=>[...(!lab.finished?[worker]:[]),...(lab.asked?[approval.row,...(!lab.answered?[question.row]:[])]:[])]
      lab.ask=()=>{lab.asked=true;return lab.refresh()}
      lab.finish=async()=>{
        let display, observed
        ensureStudioEngineProject({workspaceId:"c",conversationId:"lead",scopeKey:"abc"},(image,start)=>{
          display=image; observed=start; return {stop(){}}
        })
        display.overview={phase:"ready",library:null,overview:{coordinatorConversationId:"lead",threads:[],tasks:[],
          missionResult:{workers:[{agentId:"style",title:worker.summary,conversationId:"chat",runId:"run_c",attempt:1,status:"reported"}],
            counts:{reported:1,working:0,waiting:0}}}}
        observed()
        lab.finished=true
        await lab.refresh()
      }
      lab.ids=()=>readCurrentRunningWorkSnapshot().items.map(item=>item.runId).sort()
      window.fetch=async (url,init={})=>{
        const path=new URL(url,location.href).pathname
        if(init.method==="POST"){
          const body=JSON.parse(init.body)
          lab.posts.push({path,body})
          if(!path.endsWith("/run_b_chat/question")||lab.posts.length!==1)throw Error("Unexpected POST "+path)
          await new Promise(resolve=>lab.releasePost=resolve)
          lab.answered=true
          return Response.json({ok:true,runId:"run_b_chat",state:{runId:"run_b_chat",status:"running"}})
        }
        if(path.endsWith("/agent/running")){
          const runs=pendingRuns()
          if(lab.holdRead){
            lab.holdRead=false
            lab.stale=runs.map(r=>r.runId).sort()
            await new Promise(resolve=>lab.releaseRead=resolve)
          }
          lab.reads.push(runs.map(r=>r.runId).sort())
          return Response.json({ok:true,runs,serverNowMs:Date.now()})
        }
        if(path.endsWith("/conversations"))return Response.json({ok:true,conversations:[{id:"chat",title:"Design agent"},{id:"checks",title:"Test agent"}]})
        const run=[question,approval].find(r=>path.includes("/"+r.row.runId+"/")||path.endsWith("/"+r.row.runId))
        if(run)return Response.json({ok:true,runId:run.row.runId,events:run.events,state:replayCodevalancheAgentRunState(run.events)})
        return Response.json({ok:true,settings:{},items:[],cards:[],requests:[],openActions:[]})
      }
      const noop=()=>{}
      function App(){
        const [id,select]=React.useState("a")
        const [value,setValue]=React.useState(()=>read("a"))
        const field=React.useRef(null)
        const handlers=React.useRef(null)
        handlers.current={syncAgentPromptFromTextarea:noop,setSlashCommandTriggerFromTextarea:noop,handleComposerKeyDown:noop,
          onChangeAgentPrompt:text=>{save(id,text);setValue(text)}}
        window.navigate=href=>{
          const query=new URL(href,location.href).searchParams
          const next=query.get("workspaceId")
          if(!colors[next]||query.get("conversationId")!=="chat")throw Error("Unexpected route "+href)
          history.pushState(null,"",href)
          select(next);setValue(read(next))
        }
        return <>
          <Tabs identityKey="demo" workspaces={projects} selectedWorkspaceId={id} selectedConversationId="chat"
            sidebarCollapsed={false} onToggleSidebar={noop} onNavigateWorkspace={item=>item&&lab.nav.push([item.workspaceId,item.conversationId])}/>
          <main className="p-4" data-workspace={id}>
            {files.map(p=><section key={p.id} data-file={p.id} hidden={id!==p.id}>
              <h2 className="mb-2 text-platform-body font-medium">{p.name} / {file}</h2>
              <Diff path={file} patch={p.patch}/>
            </section>)}
            <div className="mt-4 rounded-lg border p-3">
              <Editor label={"Draft "+id} inputRef={field} handlersRef={handlers} readOnlyReason={null} disabled={false}
                value={value} predictionContext={{scope:id+":chat",running:true,facts:{},blocked:true}}/>
            </div>
          </main>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 1280, height: 720 },
  })
  page.setDefaultTimeout(8000)
  const shot = async (name: string) => {
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/abc-" + name + ".png"})
  }
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const key = (name: string) => page.keyboard.press(name)
  const tabTo = async (target: ReturnType<typeof page.locator>, reverse = false) => {
    await target.waitFor()
    for (let i = 0; i <= 30; i++) {
      if (await target.evaluate(el => el === document.activeElement)) return i
      await key(reverse ? "Shift+Tab" : "Tab")
    }
    throw Error("No keyboard path to " + target.toString())
  }
  const editor = page.locator("main textarea")
  const trigger = page.getByTestId("agent-activity")
  const beacon = page.getByRole("tab",{name:/^Beacon/})
  const panel = page.getByTestId("agent-activity-panel")
  const b = panel.locator('[data-testid="agent-activity-project"][data-workspace-id="b"]')
  const question = b.locator('[data-testid="decision-card"][data-kind="question"]')
  const approval = b.locator('[data-testid="decision-card"][data-kind="approval"]')
  const receipt = b.getByTestId("decision-done")
  const result = panel.locator('[data-testid="agent-activity-row"][data-status="result"]')
  const aFile = page.locator('[data-file="a"]')
  const viewport = aFile.getByTestId("studio-diff-viewport")
  const read = () => editor.evaluate(node => {
    const field = node as HTMLTextAreaElement
    return { text: field.value, focus: field === document.activeElement, start: field.selectionStart,
      end: field.selectionEnd, direction: field.selectionDirection }
  })
  const place = () => viewport.evaluate(el => {
    const second = el.querySelectorAll<HTMLElement>("[data-hunk]")[1]!
    const line = Array.from(el.querySelectorAll<HTMLElement>("[data-diff-row]")).find(n => n.textContent?.includes("--accent: navy;"))!
    const rect = line.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + 130, rect.top + rect.height / 2)
    return { hunk: second.innerText, offset: Math.round(second.getBoundingClientRect().top - el.getBoundingClientRect().top),
      top: rect.top, left: rect.left, visible: line.contains(hit), scroll: el.scrollTop, page: window.scrollY }
  })
  const visit = async (id: "a" | "b" | "c") => {
    await key("Control+Alt+Digit" + ({a:2,b:3,c:4})[id])
    await page.getByLabel("Draft " + id, {exact:true}).waitFor()
    await paint()
    const shown = page.locator("main section[data-file]:visible")
    assert.equal(await shown.getAttribute("data-file"), id)
    assert.equal(await shown.getByRole("heading").innerText(), ({a:"Atlas",b:"Beacon",c:"Cedar"})[id] + " / src/styles.css")
    assert.match(await shown.innerText(), new RegExp("color: " + ({a:"navy",b:"blue",c:"teal"})[id] + ";"))
    assert.equal(new URL(page.url()).searchParams.get("workspaceId"), id)
  }
  const open = async () => {
    await tabTo(trigger, true)
    await key("Enter")
    await panel.waitFor()
    await paint()
  }
  await editor.waitFor()
  await page.waitForFunction(() => Reflect.get(window, "lab").ids().includes("run_c"))
  // First establish the other file and draft, with the same relative path and chat id.
  await visit("c")
  assert.equal(await editor.inputValue(), "Review Cedar styles.")
  await shot("01-cedar")
  await visit("a")
  await tabTo(viewport)
  await key("p") // backwards from the beginning wraps to the second of two blocks
  await paint()
  const draft = "Keep the old spacing in Atlas."
  await tabTo(editor)
  await page.keyboard.type(draft)
  await key("Home")
  for (let i = 0; i < draft.indexOf("old") + 3; i++) await key("ArrowRight")
  for (let i = 0; i < 3; i++) await key("Shift+ArrowLeft")
  await paint()
  const initial = await read()
  const position = await place()
  assert.deepEqual(initial, { text:draft, focus:true, start:9, end:12, direction:"backward" })
  assert.match(position.hunk, /512/)
  assert.ok(position.scroll > 0 && Math.abs(position.offset) <= 1 && position.visible, JSON.stringify(position))
  await shot("02-reading")
  await page.evaluate(() => Reflect.get(window,"lab").ask())
  await page.getByRole("tab", {name:/^Beacon: 2 /}).waitFor()
  await paint()
  assert.deepEqual(await read(), initial)
  assert.deepEqual(await place(), position)
  await page.evaluate(() => Reflect.get(window,"lab").finish())
  await paint()
  assert.deepEqual(await read(), initial)
  assert.deepEqual(await place(), position)
  assert.equal(await panel.count(), 0)
  assert.match((await beacon.getAttribute("aria-label"))!, /^Beacon: 2 /)
  await shot("03-interruption")
  await visit("b")
  assert.equal(await editor.inputValue(), "Review Beacon styles.")
  await shot("04-beacon")
  await open()
  await question.getByRole("radio", {name:"Blue"}).waitFor()
  await approval.getByTestId("playlist-approval-allow-once").waitFor()
  assert.equal(await question.getByTestId("decision-card-title").innerText(), "Design agent")
  assert.match(await question.innerText(), /Which accent should I use in src\/styles\.css\?/)
  assert.equal(await approval.getByTestId("decision-card-title").innerText(), "Test agent")
  assert.match(await result.innerText(), /Cedar[\s\S]*1 done/)
  const blue = question.getByRole("radio", {name:"Blue"})
  await tabTo(blue)
  await key("Space")
  assert.equal(await blue.getAttribute("aria-checked"), "true")
  await tabTo(question.getByTestId("provider-question-continue"))
  await shot("05-choice")
  await key("Enter")
  await b.getByTestId("decision-undo").waitFor()
  assert.equal(await receipt.getAttribute("data-phase"), "waiting")
  assert.match(await receipt.innerText(), /Blue/)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window,"lab").posts), [])
  await shot("06-undo")
  await page.waitForFunction(() => !!Reflect.get(window,"lab").releasePost, undefined, {timeout:12_000})
  assert.equal(await receipt.getAttribute("data-phase"), "sending")
  assert.equal(await b.getByTestId("decision-undo").count(), 0)
  await shot("07-sending")

  // Freeze an actual running-work read before the answer is acknowledged.
  // The reader queues a fresh read behind this one when the POST succeeds.
  await page.evaluate(() => {
    const lab = Reflect.get(window,"lab")
    lab.holdRead=true
    void lab.refresh()
  })
  await page.waitForFunction(() => !!Reflect.get(window,"lab").releaseRead)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window,"lab").stale), ["run_b_chat","run_b_checks"])
  await page.evaluate(() => Reflect.get(window,"lab").releasePost())
  await b.locator('[data-testid="decision-done"][data-phase="sent"]').waitFor()
  await shot("08-recorded")
  await page.evaluate(() => {
    const lab = Reflect.get(window,"lab")
    lab.reopened = false
    const selector = '[data-testid="decision-card"][data-kind="question"]'
    lab.watch = new MutationObserver(changes => {
      for (const change of changes) for (const n of Array.from(change.addedNodes)) {
        if (n instanceof Element && (n.matches(selector) || n.querySelector(selector))) lab.reopened = true
      }
    })
    lab.watch.observe(document.body, { childList:true, subtree:true })
  })
  assert.equal(await question.count(), 0)
  await key("Escape")
  await panel.waitFor({state:"detached"})
  const returnSteps = await tabTo(editor)
  assert.equal(await editor.inputValue(), "Review Beacon styles.")
  await visit("a")
  const returned = await read()
  await shot("09-back")
  await page.evaluate(() => {
    const lab = Reflect.get(window,"lab")
    lab.beforeRelease=lab.reads.length
    lab.releaseRead()
  })
  await page.waitForFunction(() => {
    const lab = Reflect.get(window,"lab")
    return lab.reads.length >= lab.beforeRelease + 2 && lab.ids().join(",")==="run_b_checks"
  })
  await paint()
  const after = await read()
  const current = await place()
  await shot("10-after-late")
  // No focus(), locator.press, selection assignment, click or tab between the route and this key.
  await key("x")
  await paint()
  const typed = await read()
  t.diagnostic(JSON.stringify({initial,position,returnSteps,returned,after,current,typed}))
  await shot("11-typed")
  assert.deepEqual(returned, initial)
  assert.deepEqual(after, initial)
  assert.deepEqual(current, position)
  assert.equal(typed.text, "Keep the x spacing in Atlas.")
  assert.ok(typed.focus && typed.start === 10 && typed.end === 10)
  await open()
  await approval.getByTestId("playlist-approval-allow-once").waitFor()
  // Wait beyond the folded receipt itself, otherwise it could mask a stale request.
  await receipt.waitFor({state:"detached",timeout:12_000})
  await paint()
  await shot("12-handoff")
  assert.equal(await question.count(), 0)
  assert.match((await beacon.getAttribute("aria-label"))!, /^Beacon: 1 /)
  assert.equal(await b.getByTestId("decision-card").count(), 1)
  assert.match(await result.innerText(), /Cedar[\s\S]*1 done/)
  const report = await page.evaluate(() => {
    const lab = Reflect.get(window,"lab")
    lab.watch.disconnect()
    return {nav:lab.nav,posts:lab.posts,reopened:lab.reopened,drafts:lab.drafts(),replies:lab.reads.slice(lab.beforeRelease)}
  })
  t.diagnostic(JSON.stringify(report))
  assert.equal(report.reopened, false)
  assert.deepEqual(report.replies.slice(0,2), [["run_b_chat","run_b_checks"],["run_b_checks"]])
  assert.deepEqual(report.nav, [["c","chat"],["a","chat"],["b","chat"],["a","chat"]])
  assert.deepEqual(report.drafts,[typed.text,"Review Beacon styles.","Review Cedar styles."])
  assert.equal(report.posts.length, 1)
  assert.match(report.posts[0].path, /\/run_b_chat\/question$/)
  assert.equal(report.posts[0].body.requestId,"rq_b")
  assert.deepEqual(report.posts[0].body.answers.accent.selectedOptionIds, ["blue"])
  assert.deepEqual(errors, [])
})
