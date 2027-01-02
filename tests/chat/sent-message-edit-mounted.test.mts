import { getEnvironment } from "../../lib/config/environment.ts"
import ts from "typescript"
import test from "node:test"
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"
import { readCommittedSource,buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import en from "../../lib/localization/texts/en/studio.json" with { type: "json" }
import ar from "../../lib/localization/texts/ar/studio.json" with { type: "json" }

const baseline = getEnvironment().ASTRA_EDIT_BASELINE === "1"
const shots = getEnvironment().ASTRA_SHOTS
const finalShots = getEnvironment().ASTRA_FINAL_SHOTS
const timeline = "app/studio/_components/CodevalancheStudioChatTimeline"
const before = baseline ? ts.transpileModule(readCommittedSource("b57beebf3db2929ffd2cea727bfdc0aba3d94f0c",timeline+".tsx"),{
  compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:timeline+".tsx",
}).outputText.replaceAll('require("./','require("@/app/studio/_components/') : ""
const entry = `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {ChatMessage} from "@/app/studio/_components/CodevalancheStudioChatTimeline"
  ${baseline ? "const Provider = ({children}) => children" : 'import {SentMessageEditProvider as Provider} from "@/app/studio/_components/containers/SentMessageEditProvider"'}
  import {setCodevalancheAppearancePreference} from "@/lib/ui/codevalancheAppearanceRuntime"
  import {readStoredComposerRunDraftState} from "@/app/studio/_components/containers/studioComposerDraftStorage"
  import {registerStudioMixProtection} from "@/app/studio/_components/codevalancheStudioMixProtection"
  window.asked = 0
  registerStudioMixProtection(()=>window.unfinished?"Discard edits?":null,()=>{window.asked++;return true})
  setCodevalancheAppearancePreference(window.skin)
  const rtl = document.documentElement.dir === "rtl"
  const file = {kind:"document",id:"file",batchId:"batch",sizeBytes:98,fileName:"notes.txt",mimeType:"text/plain"}
  const question = {id:"message:desktop-run-user:run_1",kind:"user",body:rtl?"لخص الملاحظات في ثلاثة أسطر.":"Summarize these notes in three lines.", origin:{taskId:"c"}, relatedId:"run_1",changedPaths:[],attachments:[file]}
  const answer = {id:"message:desktop-run-assistant:run_1",kind:"agent",body:rtl?"حفظت الملخص في ملف منفصل.":"I saved the summary in a separate file.",origin:{taskId:"c"},relatedId:"run_1",changedPaths:["summary.txt"]}
  const entries = window.skin === "dark" ? [{...answer,id:"message:desktop-run-assistant:earlier",relatedId:"earlier"},question,answer] : [question,answer]
  const props = {title:"Prompt",workspaceId:"w",conversationId:"c",createdAt:"2026-11-17T08:40:00Z",changedPaths:[],changedFiles:[],changedFileDiffs:[],changedFilesCollapsed:false,copied:false,onCopy:()=>{}}
  const choice = {driverId:rtl?"anthropic-cli":"codex",harnessId:rtl?"claude-code":"codex",connectionId:"fixture",modelId:"fixture"}
  window.visits = [];window.sent = [];window.reports = []
  const ports = {
    input:{setError:text=>window.reports.push(text),selectedWorkspace:{id:"w"}, conversationId:"c",conversation:{entries},composerDraftStorageSubject:{tenantId:"test", userId:"test"}},
    delivery:{submitDraftAfterPermission:async ({draft})=>{window.sent.push(draft);return true}},
    session:{modelAuthorityIdentity:"sample",setStudioFeedbackToast:toast=>window.reports.push(toast.message),chatInputRef:{current:null},activeConversationKey:"w:c",activeConversationKeyRef:{current:"w:c"},chat:{selectedChatModelId:choice.driverId+":fixture",chatModelsStatus:"ready",queuedPrompts:[]},
      isActiveConversationChatStateCurrent:true, isSubmittingRef:{current:new Map()}, router:{push:url=>window.visits.push(url),refresh(){}}},
    run:{agentChatRunActivity:{isRunning:false},readWorkingRun:()=>({isRunning:false}), readPendingHandoffRunId:()=>null},
    draft:{captureComposerDraftSubmissionState:()=>({isContentCurrent:()=>true}),composerDraftRef:{current:null},getActiveComposerDraftWorkspaceRevision:()=>"rev"},
    access:{selectedRunModelChoice:choice,hasCurrentModelAuthority:()=>true,captureCurrentModelAuthorityTicket:()=>({}),isModelAuthorityTicketCurrent:()=>true,
      permissionDiscovery:{isPolicyCurrent:()=>true},nativePermissionAdmission:{wait:async()=>"admitted"},
      readNativePermissionForSubmit:()=>rtl?{contractId:"claude-code",value:"default",native:{permissionMode:"default"}}:({contractId:"codex",value:"read-only",native:{permissions:"read-only"}}),
      selectedChatModelIntelligence:null,resolvedModelSelection:{runnable:true},selectedHarnessId:choice.harnessId},
  }
  window.invalidate = () => {window.invalidated=true; ports.access.isModelAuthorityTicketCurrent = ()=>false}
  window.restore = () => {ports.access.isModelAuthorityTicketCurrent = ()=>true}
  const root = createRoot(document.getElementById("root"))
  window.failBeforeLaunch = () => {
    question.id = "message:desktop-run-user:run_2"
    answer.id = "message:desktop-run-assistant:run_2"
    question.relatedId = answer.relatedId = "run_2"
    answer.status = "blocked"
    answer.changedPaths = []
    answer.body = "The run failed before this tool started."
    ports.input = {...ports.input,conversation:{entries:[question,answer]},conversationId:"c"}
    ports.session = {...ports.session,activeConversationKey:"w:c",chat:{...ports.session.chat,agentPrompt:"",pendingChatAttachments:[]}}
    ports.draft = {...ports.draft,composerDraftRef:{current:null}}
    show()
  }
  const show = () => root.render(
    <main className="cv-chat-flow" style={{padding:36}}>
      <Provider {...ports}>
        <ChatMessage {...props} id={question.id} role="user" body={question.body} attachments={[file]}/>
        <ChatMessage {...props} id={answer.id} title="Agent" role="assistant" body={answer.body}/>
      </Provider>
    </main>)
  ports.session.router.push = url => {
    window.visits.push(url)
    const stored = readStoredComposerRunDraftState(ports.input.composerDraftStorageSubject,"w","branch","rev")
    const seed = stored.draft
    ports.input = {...ports.input,conversation:{entries:[]},conversationId:"branch"}
    ports.session = {...ports.session,activeConversationKey:"w:branch",chat:{...ports.session.chat,agentPrompt:seed.body,pendingChatAttachments:seed.attachments}}
    ports.draft = {...ports.draft,composerDraftRef:{current:seed}}
    show()
  }
  show()
  window.__ready = true
`
test("sent prompt keeps its attachment, Escape cancels, failed fork keeps the words and never runs undo",async t=>{
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const css = await motionRegressionCss()
  for (const [language,direction,theme] of [["en","ltr","light"],["en","ltr","dark"],["ar","rtl","dark"]] as const) {
    await t.test(language + " " + theme,async sub=>{
      const copy = {...en,"studio.sentEdit.send":"Send","studio.sentEdit.preserved":"The old conversation is kept.","studio.sentEdit.undo":"Also undo file changes",
        "studio.sentEdit.kept":"Some changes were left in place. {files}","studio.sentEdit.failed":"The branch could not start here. Your edit is still available.", ...language === "ar" ? ar : {}}
      const script = await buildCodevalancheChromiumBundle({
        entry,
        stubsBySpec:{mermaid:"exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};"},
        stubsByModule:{
          ...(baseline ? {[timeline]:before}:{}),
          "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(copy,language),
          "app/studio/_components/containers/agentChatContainerHelpers":"exports.buildBranchConversationTitle = body => body; exports.buildStudioConversationHref = (w,c) => w + '/' + c",
        },
      })
      const page = await browser.newPage({viewport:{width:720,height:350},reducedMotion:"reduce"})
      await page.addInitScript(skin=>Reflect.set(window,"skin",skin),theme)
      sub.after(()=>page.close())
      page.setDefaultTimeout(4000)
      const calls:string[] = []
      let succeeds=false, stale=false, reads=0
      let failed=false, started=false
      await page.route("**/*",async route=>{
        const url = new URL(route.request().url())
        const method = route.request().method()
        if(url.pathname.endsWith("/runs/run_2")) {
          return route.fulfill({json:{ok:true,runId:"run_2",state:{runId:"run_2",workspace:{id:"w",conversationId:"c"},
            status:"failed",finishedAt:"2026-11-17T08:41:00Z",cancelRequested:false,recovery:null,pendingUserQuestion:null,
            evidence:[],planProposals:[],externalDiffDecisions:[],degradedEvents:[],pendingApprovalIds:[],
            toolCalls:[{toolCallId:"external_run_2",capabilityId:"external_agent.run",providerId:"external-agent",status:"failed",
              error:{code:"run_failed_before_tool_start"},stdout:[],stderr:[],...(started?{startedAt:"2026-11-17T08:40:00Z"}:{})}],
          }}})
        }
        if(url.pathname.endsWith("/runs/earlier")) {
          reads++
          const claude = language === "ar"
          const last = claude ? {type:"assistant",uuid:"11111111-2222-3333-4444-555555555555",message:{model:"model"}}
            : {eventType:"turn/completed",raw:{threadId:"thread",turn:{id:"turn"}}}
          return route.fulfill({json:{ok:true,runId:"earlier",state:{
            runId:"earlier",workspace:{id:"w",conversationId:"c"},engine:{modelChoice:{connectionId:"fixture",
              harnessId:claude?"claude-code":"codex",driverId:claude?"anthropic-cli":"codex"}},
            evidence:[{kind:"stream_json",content:JSON.stringify({type:"system",subtype:"init",codevalanche_session_fingerprint:"a".repeat(64)})},
              {kind:"stream_json",content:JSON.stringify(last)}],
            toolCalls:[{capabilityId:"external_agent.run",output:{codex:{threadId:"thread"}}}],
          }}})
        }
        if(url.pathname.endsWith("/fork")){
          calls.push(route.request().postData() ?? "")
          if(stale) await page.evaluate(()=>Reflect.get(window,"invalidate")())
          return route.fulfill({json:succeeds ? {ok:true,conversation:{id:"branch",forkedFromConversationId:"c",forkedFromRunId:theme==="dark"?"earlier":null,forkedFromMessageId:theme==="dark"?"desktop-run-assistant:earlier":null}} : {ok:false}})
        }
        if(url.pathname.endsWith("/agent-turns")){
          if(method !== "GET"){ calls.push("undo");return route.fulfill({status:409,json:{ok:false,conflicts:["summary.txt"]}}) }
          if(failed) return route.fulfill({json:{ok:true,turn:null}})
          return route.fulfill({json:{ok:true,turn:{id:"run_1",createdAtMs:1,updatedAtMs:2,status:"complete",changes:[{kind:"modified",path:"summary.txt"}]}}})
        }
        return route.fulfill({json:{ok:true}})
      })
      const {errors} = await openCodevalancheChromiumBundle(sub, script, {page,language,direction,theme,initialCss:css})
      const user = page.getByTestId("studio-chat-message-user")
      await user.locator(".cv-user-bubble").hover()
      const shot = async () => { if(shots) await page.screenshot({path:shots + "/" + (baseline?"before":"after") + "-" + language + "-" + theme + ".png"}) }
      assert.equal(await page.locator("html").evaluate(el=>el.classList.contains("dark")),theme==="dark")
      if(baseline) await shot()
      const edit = user.getByRole("button",{name:copy["studio.remaining.edit"],exact:true})
      if (!baseline) await edit.waitFor()
      assert.equal(await edit.count(),1,"Edit next to Copy")
      assert.equal(reads,theme==="dark"?1:0)
      await edit.click()
      const area = user.getByRole("textbox")
      const original = await area.inputValue()
      await area.fill("Cancel this")
      await area.press("Escape")
      assert.equal(await area.count(),0)
      await edit.click()
      assert.equal(await area.inputValue(),original)
      const updated = language === "ar" ? "لخص الملاحظات في سطر واحد." : "Summarize these notes in one line."
      await area.fill(updated)
      const checkbox = user.getByRole("checkbox")
      await checkbox.waitFor()
      assert.equal(await checkbox.isChecked(),false)
      await user.getByText("notes.txt",{exact:true}).first().waitFor()
      await shot()
      await checkbox.check()
      const saved = user.getByText(copy["studio.sentEdit.preserved"],{exact:true})
      const send = user.getByRole("button",{name:copy["studio.sentEdit.send"],exact:true})
      const capture = async (label:string) => {
        if (!finalShots) return
        for (const width of [944,390]) {
          await page.setViewportSize({width,height:520})
          await page.screenshot({path:finalShots+"/"+label+"-"+language+"-"+theme+"-"+width+".png"})
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth))
        }
      }
      await capture((await saved.count())?"after":"before")
      assert.equal(await saved.count(),1,"say that the original is kept below the editor")
      const warning = user.getByTestId("sent-edit-secret-warning")
      const dummy = "sk-proj-" + "EXAMPLE".repeat(4)
      const sensitive = updated + " " + dummy
      await area.fill(sensitive)
      assert.equal(await warning.count(),1,"warn locally before branch creation and file undo")
      assert.equal(await send.isDisabled(),true)
      const confirm = warning.getByRole("button",{name:copy["studio.composer.secretSend"]})
      await area.evaluate((field,text)=>{(field as HTMLTextAreaElement).value=text},sensitive+"!")
      await confirm.click()
      assert.equal(calls.length,0)
      await warning.getByRole("button",{name:copy["studio.composer.secretRemove"]}).click()
      assert.equal(await area.inputValue(),updated+" !")
      assert.equal(await warning.count(),0)
      assert.equal(await checkbox.isChecked(),true)
      await area.fill(sensitive)
      await confirm.click()
      await user.getByText(copy["studio.sentEdit.failed"],{exact:true}).waitFor()
      assert.equal((await area.inputValue())===sensitive,true)
      assert.equal(calls[0]!.includes(dummy),false,"a confirmed key never becomes the branch title")
      assert.equal(await send.isDisabled(),true)
      await area.fill(updated)
      assert.equal(calls.length,1)
      assert.equal(JSON.parse(calls[0]!).beforeSourceMessage,true)
      assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"visits")),[])
      succeeds=true
      if (!baseline) {
        // Unfinished work answers first: no branch is made and the edited words stay.
        await page.evaluate(()=>Reflect.set(window,"unfinished",true))
        await send.click()
        assert.deepEqual([await page.evaluate(()=>Reflect.get(window,"asked")),calls.length,await area.inputValue()],[1,1,updated])
        await page.evaluate(()=>Reflect.set(window,"unfinished",false))
      }
      if(theme==="light"){
        stale=true
        await send.click()
        await page.waitForFunction(()=>Reflect.get(window,"invalidated") === true)
        await user.getByRole("alert").waitFor()
        assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"visits")),[])
        assert.equal(await area.inputValue(),updated)
        assert.equal(calls.length,2)
        stale=false
        await page.evaluate(()=>Reflect.get(window,"restore")())
      }
      if(language === "ar") await checkbox.uncheck()
      await send.click()
      await page.waitForFunction(()=>Reflect.get(window,"sent").length>0)
      const [sent,visits,reports] = await page.evaluate(()=>["sent","visits","reports"].map(k=>Reflect.get(window,k)))
      assert.equal(sent.length,1)
      assert.equal(sent[0].body,updated)
      assert.equal(sent[0].conversationId,"branch")
      assert.equal(sent[0].attachments[0].id,"file")
      assert.equal(sent[0].attachmentBatchId,"batch")
      assert.deepEqual(visits,["w/branch"])
      assert.equal(calls.filter(s=>s==="undo").length,language==="ar"?0:1)
      if(language !== "ar") assert.match(reports[0],/summary\.txt/u)
      failed=true
      const beforeRetry = calls.length
      await page.evaluate(()=>Reflect.get(window,"failBeforeLaunch")())
      await page.getByText("The run failed before this tool started.").first().waitFor()
      await user.locator(".cv-user-bubble").hover()
      await edit.click()
      await area.fill(updated)
      await capture("retry")
      assert.equal(await saved.count(),0)
      assert.equal(await checkbox.count(),0)
      started=true
      await send.click()
      await user.getByRole("alert").waitFor()
      assert.equal(await area.inputValue(),updated)
      assert.equal(await page.evaluate(()=>Reflect.get(window,"sent").length),1)
      started=false
      await send.click()
      await page.waitForFunction(()=>Reflect.get(window,"sent").length===2)
      const retried = await page.evaluate(()=>Reflect.get(window,"sent")[1])
      // Retry is in sight without pointing at the message, and a double press sends it once.
      const retry = user.getByRole("button",{name:copy["studio.core.retry"],exact:true})
      await page.mouse.move(0,0)
      await retry.waitFor()
      await capture("retry-button")
      started=true
      await retry.click()
      await user.getByText(copy["studio.failure.actionFailed"],{exact:true}).waitFor()
      assert.equal(await page.evaluate(()=>Reflect.get(window,"sent").length),2,"an agent that did start gets nothing twice")
      started=false
      await retry.dblclick()
      await page.waitForFunction(()=>Reflect.get(window,"sent").length===3)
      await user.locator('[data-testid="sent-message-retry"]:disabled').waitFor()
      const again = await page.evaluate(()=>Reflect.get(window,"sent").slice(2))
      assert.deepEqual(again.map((draft:Record<string,unknown>)=>[draft.body,draft.replaceRunId,draft.conversationId]),[[original,"run_2","c"]])
      assert.equal(await retry.isDisabled(),true)
      assert.equal(retried.conversationId,"c")
      assert.equal(retried.replaceRunId,"run_2")
      assert.equal(retried.body,updated)
      assert.equal(retried.attachments[0].id,"file")
      assert.equal(calls.length,beforeRetry,"in-place retries do not fork or undo")
      assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"visits")),["w/branch"])
      // A deliberately simulated HTTP conflict also reaches the browser console.
      assert.deepEqual(errors.filter(error=>!error.includes("409 (Conflict)") || !error.endsWith("/w/agent-turns)")),[])
    })
  }
})
