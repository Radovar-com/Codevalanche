import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const shots = getEnvironment().ASTRA_RESUME_SHOTS
const before = getEnvironment().ASTRA_RESUME_BEFORE === "1"
const sourceRevision = before ? "a09d9ebb5edfcf12a1530c28058287ee371a84f3" : undefined
const destination = "cwc_resume_" + "b".repeat(48)
const copy = {
  "studio.resume.summary":before ? "From a summary" : "From selected excerpts", "studio.resume.full":"Full conversation",
  "studio.resume.summaryNote":before ? "A new chat keeps the original intact. The summary also uses context."
    : "Excerpts from the old chat use some context. The original stays unchanged.",
  "studio.resume.origin":"From the old conversation",
  "studio.core.showMore":"Show more",
  "studio.resume.fullNote":"Claude reads the whole conversation again.",
  "studio.resume.little":"Uses little", "studio.resume.lot":"Uses a lot",
  "studio.resume.failed":"Couldn’t start a new chat. Try again or choose Full conversation.",
  "studio.session.recovery.continue":"Continue",
}

const entry = `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {flushSync} from "react-dom"
  import {Button} from "@/components/ui/button"
  import {Textarea} from "@/components/ui/textarea"
  import {SentMessageEditProvider} from "@/app/studio/_components/containers/SentMessageEditProvider"
  import {availableSentEdits} from "@/app/studio/_components/containers/sentMessageEdit"
  import {readStoredComposerRunDraftState} from "@/app/studio/_components/containers/studioComposerDraftStorage"
  import {setCodevalancheAppearancePreference} from "@/lib/ui/codevalancheAppearanceRuntime"
  import {useClaudeResume} from "@/app/studio/_components/containers/useClaudeResume"
  import {ClaudeResumeChoices} from "@/app/studio/_components/ClaudeResumeChoices"
  import {CodevalancheStudioChatMessageView,CodevalancheStudioUserMessageText} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
  ${before ? "const ClaudeResumeOrigin = ()=>null" : 'import {ClaudeResumeOrigin} from "@/app/studio/_components/ClaudeResumeOrigin"'}
  const destination = "${destination}"
  setCodevalancheAppearancePreference(window.skin)
  import {createCodevalancheChatPresentationState} from "@/lib/agent/codevalancheChatPresentationState"
  import {projectCodevalancheAgentStudioContextOccupancy} from "@/lib/agent/codevalancheAgentStudioProjection"
  const choice = {driverId:"anthropic-cli",harnessId:"claude-code",connectionId:"a".repeat(32),modelId:"fixture"}
  const now = Date.now()
  const age = days => new Date(now - days * 86_400_000).toISOString()
  const question = {id:"message:desktop-run-user:run",kind:"user",body:"Build an offline map",createdAt:age(40),relatedId:"run",changedPaths:[]}
  const answer = {id:"message:desktop-run-assistant:run",kind:"agent",body:"I saved the map. "+ "A".repeat(42000)+" and wrote a test.",createdAt:age(35),relatedId:"run",changedPaths:[]}
  const state = {runId:"run",status:"completed",engine:{selectedModelId:"anthropic-cli:fixture",modelChoice:choice},
    pendingApprovalIds:[],toolCalls:[],evidence:[],planProposals:[],approvalRequests:[],approvals:[],recovery:null}
  const restored = createCodevalancheChatPresentationState({state,full:true,harnessId:choice.harnessId})
  const result = {type:"result",num_turns:1,usage:{input_tokens:10000,cache_read_input_tokens:170000},modelUsage:{fixture:{contextWindow:200000}}}
  restored.apply({recordedEvent:{kind:"evidence.added",runId:"run",seq:1,ts:age(35),
    payload:{kind:"stream_json",capabilityId:"external_agent.run",content:JSON.stringify(result)}}})
  const occupancy = projectCodevalancheAgentStudioContextOccupancy(restored.snapshot(state).contextOccupancy)
  const text = document.documentElement.dir === "rtl" ? "أكمل من حيث توقفنا." : "Continue where we left off."
  const ports = {
    input:{selectedWorkspace:{id:"w"},conversationId:"c",conversation:{entries:[question,answer]},composerDraftStorageSubject:{tenantId:"test",userId:"test"}},
    delivery:{submitDraftAfterPermission:async ({draft})=>{
      window.sent.push(draft)
      ports.session.chat.localEntries = [{role:"user",id:"local",body:draft.body}]
      show()
      return true
    }},
    session:{modelAuthorityIdentity:"sample",chatInputRef:{current:null},activeConversationKey:"w:c",activeConversationKeyRef:{current:"w:c"},
      chat:{agentPrompt:text,pendingChatAttachments:[],composerReferences:[],localEntries:[],selectedChatModelId:"anthropic-cli:fixture",chatModelsStatus:"live",queuedPrompts:[]},
      isActiveConversationChatStateCurrent:true, isSubmittingRef:{current:new Map()}, router:{}},
    run:{desktopAgentContextOccupancy:{status:"completed",runId:"run",occupancy},readDesktopAgentProjection:()=>null,
      agentChatRunActivity:{isRunning:false},readWorkingRun:()=>({isRunning:false}), readPendingHandoffRunId:()=>null},
    draft:{captureComposerDraftSubmissionState:()=>({isContentCurrent:()=>true}),composerDraftRef:{current:null},getActiveComposerDraftWorkspaceRevision:()=>"rev"},
    access:{selectedRunModelChoice:choice,hasCurrentModelAuthority:()=>true,captureCurrentModelAuthorityTicket:()=>({}),isModelAuthorityTicketCurrent:()=>true,
      permissionDiscovery:{isPolicyCurrent:()=>true},nativePermissionAdmission:{wait:async()=>"admitted"},
      readNativePermissionForSubmit:()=>({contractId:"claude-code",value:"default",native:{permissionMode:"default"}}),selectedChatModelIntelligence:null,resolvedModelSelection:{runnable:true}},
  }
  const root = createRoot(document.getElementById("root"))
  window.sent = []
  window.full = []
  const show = () => root.render(<Screen/>)
  function Screen() {
    const offer = useClaudeResume(ports)
    const send = e => {
      e.preventDefault()
      const body = ports.session.chatInputRef.current.value
      if (!offer?.intercept(body)) window.full.push(body)
    }
    const sent = window.sent[0]
    const displayed = sent && [...ports.input.conversation.entries,...ports.session.chat.localEntries]
    return <SentMessageEditProvider key={window.reopened ? "reopened" : "live"} {...ports}>
      {sent && <section className="space-y-4 p-5">
        <h2 className="truncate font-semibold">{sent.body}</h2>
        {displayed.map(row=><CodevalancheStudioChatMessageView key={row.id} messageId={row.id} role="user">
          <ClaudeResumeOrigin id={row.id} conversationId={ports.input.conversationId} />
          <CodevalancheStudioUserMessageText body={row.body} />
        </CodevalancheStudioChatMessageView>)}
      </section>}
      <form className="space-y-3 p-5" onSubmit={send}>
        <ClaudeResumeChoices offer={offer}/>
        <div className="flex items-center gap-2">
          <Textarea rows={2} ref={ports.session.chatInputRef} value={ports.session.chat.agentPrompt} onChange={event=>{ports.session.chat.agentPrompt = event.currentTarget.value;show()}} />
          <Button type="submit">Send</Button>
        </div>
      </form>
    </SentMessageEditProvider>
  }
  ports.session.router.push = url => {
    const seed = readStoredComposerRunDraftState(ports.input.composerDraftStorageSubject,"w",destination,"rev").draft
    window.seed = seed
    const resumeOrigin = {conversationId:destination,sourceConversationId:ports.input.conversationId,firstEntryId:null}
    ports.input = {...ports.input,conversation:{workspaceId:"w",entries:[],resumeOrigin},conversationId:destination}
    ports.session = {...ports.session,activeConversationKey:"w:"+destination,activeConversationKeyRef:{current:"w:"+destination},chat:{...ports.session.chat,agentPrompt:seed.body}}
    ports.draft = {...ports.draft,composerDraftRef:{current:seed}}
    show()
  }
  window.reopen = () => {
    const first = {id:"message:desktop-run-user:fresh",kind:"user",body:window.sent[0].body,
      relatedId:"fresh",origin:{taskId:destination},changedPaths:[],createdAt:age(0)}
    const followup = {...first,id:"message:desktop-run-user:next",relatedId:"next",body:"One more thing"}
    const report = ports.input.conversation
    ports.input.conversation = {...report,entries:[first,followup],resumeOrigin:{...report.resumeOrigin,firstEntryId:first.id}}
    window.editText = availableSentEdits({workspaceId:"w",conversationId:destination,harnessId:"claude-code",
      older:false,running:false},ports.input.conversation.entries).get(first.id)?.row.body
    ports.session.chat.localEntries = []
    ports.session.chat.agentPrompt = ""
    window.reopened = true
    flushSync(show)
  }
  window.configure = (options = {}) => {
    ports.input = {...ports.input,conversationId:options.id ?? "c",conversation:{entries:[question,{...answer,createdAt:age(options.days ?? 35)}]}}
    ports.session = {...ports.session,chat:{...ports.session.chat,agentPrompt:options.prompt ?? text}}
    ports.run.desktopAgentContextOccupancy = {status:"completed",runId:"run",occupancy:{...occupancy,...options.reading}}
    ports.access.selectedRunModelChoice = {...choice,harnessId:options.harness ?? "claude-code"}
    flushSync(show)
  }
  show()
  window.__ready = true
`

test("Claude resume uses bound readings, waits for Send and retains the draft on failure", async t => {
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const css = await motionRegressionCss()
  for (const [language,direction,theme] of [["en","ltr","light"],["en","ltr","dark"],["ar","rtl","dark"]] as const) {
    await t.test(language + " " + theme, async sub => {
      const script = await buildCodevalancheChromiumBundle({entry,sourceRevision,stubsBySpec:{
        "next/navigation":"exports.useSearchParams=()=>new URLSearchParams('workspaceId=w')",
        "next/link":"const React=require('react');exports.__esModule=true;exports.default=({prefetch,...props})=>React.createElement('a',props)",
      },stubsByModule:{
        "app/studio/_components/CodevalancheStudioVisualDock":"module.exports={}",
        "app/studio/_components/CodevalancheStudioHandoffDivider":"module.exports={}",
        "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(copy,language),
        "app/studio/_components/containers/agentChatContainerHelpers":"exports.buildStudioConversationHref = (w,c) => '/studio?workspaceId='+w+'&conversationId='+c",
      }})
      const page = await browser.newPage({reducedMotion:"reduce"})
      sub.after(()=>page.close())
      await page.addInitScript(skin=>Reflect.set(window,"skin",skin),theme)
      page.setDefaultTimeout(4500)
      let creates = 0
      const requests: Record<string,unknown>[] = []
      await page.route("**/conversations",async route=>{
        assert.equal(route.request().method(),"POST")
        requests.push(route.request().postDataJSON())
        creates++
        const conversation = {id:destination,workspaceId:"w",forkedFromConversationId:"other",
          forkedFromRunId:"run",forkedFromMessageId:"desktop-run-assistant:run"}
        return route.fulfill({json:creates===1 ? {ok:false} : {ok:true,conversation}})
      })
      const {errors} = await openCodevalancheChromiumBundle(sub,script,{page,language,direction,theme,initialCss:css})
      const editor = page.getByRole("textbox")
      const text = await editor.inputValue()
      const radios = page.getByRole("radio")
      const send = page.getByRole("button",{name:"Send"})
      if (shots) for (const width of [780,360]) {
        await page.setViewportSize({width,height:450})
        await page.screenshot({path:shots+"/"+(before?"before":"after")+"-"+language+"-"+theme+"-"+width+".png"})
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth))
      }
      assert.equal(await radios.count(),2)
      assert.equal(await radios.first().getAttribute("aria-checked"),"true")
      const configure = async (value:object)=>page.evaluate(input=>Reflect.get(window,"configure")(input),value)
      for (const option of [{prompt:""},{harness:"codex"},{days:29},{reading:{activeContextTokens:149999}},
        {reading:{effectiveWindowTokens:null}},{reading:{source:"estimated"}},{reading:{connectionId:"other"}}]) {
        await configure(option)
        assert.equal(await radios.count(),0)
      }
      await configure({days:30,reading:{activeContextTokens:150000}})
      await radios.last().click()
      await radios.first().click()
      assert.equal(creates,0)
      await send.click()
      await page.getByRole("alert").waitFor()
      assert.equal(await editor.inputValue(),text)
      await radios.last().click()
      await send.click()
      assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"full")),[text])
      await configure({})
      assert.equal(await radios.count(),0)
      await configure({id:"other"})
      await send.click()
      await page.waitForFunction(()=>Reflect.get(window,"sent").length===1)
      const [draft] = await page.evaluate(()=>Reflect.get(window,"sent"))
      const bubble = page.locator(".cv-user-bubble > p").first()
      await bubble.waitFor()
      const link = page.getByRole("link",{name:"From the old conversation"})
      if (!before) assert.equal(await link.count(),1)
      await page.evaluate(()=>Reflect.get(window,"reopen")())
      if (shots) for (const width of [780,360]) {
        await page.setViewportSize({width,height:450})
        await page.screenshot({path:shots+"/"+(before?"before":"after")+"-sent-"+language+"-"+theme+"-"+width+".png"})
      }
      assert.equal(creates,2)
      assert.equal(draft.conversationId,destination)
      assert.equal(draft.modelChoice.harnessId,"claude-code")
      assert.deepEqual({
        shown:await bubble.textContent() === text,
        selected:await bubble.evaluate(node=>{
          const range = document.createRange()
          range.selectNodeContents(node)
          return range.toString()
        }) === text,
        editable:await page.evaluate(()=>Reflect.get(window,"editText")) === text,
        storedDraft:await page.evaluate(()=>Reflect.get(window,"seed").body) === text,
        submitted:draft.body === text,
        cleanTitle:!(await page.locator("h2").innerText()).includes("quotedHistory"),
      },{shown:true,selected:true,editable:true,storedDraft:true,submitted:true,cleanTitle:true})
      assert.equal(requests[1]?.initialPrompt,text)
      assert.equal(requests[1]?.resumeFromConversationId,"other")
      assert.equal(requests[1]?.resumeFromMessageId,"desktop-run-assistant:run")
      assert.doesNotMatch(JSON.stringify([requests,draft]),/quotedHistory|offline map|and wrote a test/)
      assert.equal(await link.count(),1)
      assert.equal(await link.getAttribute("href"),"/studio?workspaceId=w&conversationId=other")
      assert.equal(await page.locator(".cv-user-bubble").count(),2)
      assert.equal(await page.evaluate(()=>Reflect.get(window,"sent").length),1)
      assert.deepEqual(errors,[])
    })
  }
})
