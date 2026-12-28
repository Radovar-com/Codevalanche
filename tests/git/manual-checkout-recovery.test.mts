import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import test from "node:test"
import assert from "node:assert/strict"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

test("all 18 locales explain the saved destination and have a return action", async () => {
  const { CODEVALANCHE_UI_LOCALE_TAGS } = await import("../../lib/localization/codevalancheLocaleCatalog.ts")
  const { manualCheckoutRecovery } = await import("../../lib/localization/codevalancheStudioManualCheckoutCopy.ts")
  const copy = CODEVALANCHE_UI_LOCALE_TAGS.map(manualCheckoutRecovery)
  for (const key of ["message","action"] as const) {
    assert.ok(new Set(copy.map(row => row[key].trim())).size >= 18)
    assert.ok(copy.every(row => row[key].trim().length > 0))
  }
})

test("the Studio form shows checkout activity without offering a refused launch and recovers a saved draft explicitly", async t => {
  const bundle = await build({ bundle: true, loader: { ".css": "empty" }, charset: "utf8", write: false, define: { "process.env": "{}" }, format: "esm", jsx: "automatic", stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {TooltipProvider} from "./components/ui/tooltip"
    import {CodevalancheStudioChatComposerView as View} from "./app/studio/_components/CodevalancheStudioChatComposerView"
    import {useCodevalancheComposerProjectContext} from "./app/studio/_components/useCodevalancheComposerProjectContext"
    import {useCodevalancheStudioComposerSubmitActions} from "./app/studio/_components/useCodevalancheStudioComposerSubmitActions"
    import {publishCodevalancheStudioTaskOrder} from "./app/studio/_components/codevalancheStudioTaskOrder"
    import {publishStudioEngineRunningWork} from "./app/studio/_components/codevalancheStudioEngineState"
    import {notificationSessionScope} from "./lib/desktop/notifications/notificationStateRead"
    import {refreshCodevalancheSession} from "./lib/codevalanche/session/codevalancheSessionStore"
    import {installCodevalancheLocalizationSource,refreshCodevalancheLocalization} from "./lib/localization/codevalancheLocalizationRuntime"
    import {useCodevalancheStudioLocalization} from "./lib/localization/codevalancheStudioLocalization"
    installCodevalancheLocalizationSource(async()=>({settings:{uiLocale:"en",timeFormat:"system"},writable:false}))
    const noop=()=>{}
    window.sent=[]
    const drafts = window.drafts = {
      A: {additionalFolderPaths:[],environment:{kind:"existing-worktree",path:"C:/A/copy"}},
      B: {additionalFolderPaths:[],environment:{kind:"new-worktree",branch:"review",startPoint:"main"}},
      C: {additionalFolderPaths:[],environment:null},
      D: {additionalFolderPaths:[],environment:{kind:"existing-worktree",path:"C:/D/old"}}
    }
    function App(){
      const [id,select] = React.useState("C")
      window.select=select
      const {translator}=useCodevalancheStudioLocalization()
      const workspace = { id, name:"Demo "+id, rootDir:"C:/"+id+"/main", gitInitialized:true }
      const composerFormRef = React.useRef(null), chatInputRef = React.useRef(null), empty=React.useRef(null)
      const harnessId = id==="B" ? "claude-code" : "codex"
      const driverId = id==="B" ? "anthropic-cli" : "codex"
      const model = {id:driverId+":fixture",label:"Fixture",provider:driverId,modelChoice:{harnessId,driverId,connectionId:"fixture",modelId:"fixture"}}
      const input = {selectedWorkspace:workspace,conversationId:id==="D" ? "existing" : "draft-new",agentPrompt:"Check",chatInputRef,
        composerExecutionContext:drafts[id],onChangeComposerExecutionContext:value=>drafts[id]=value,
        onSetChatModelPickerView:noop,onSetChatModelPickerOpen:noop,selectedChatModel:model,selectedChatModelId:model.id,chatModelsStatus:"live",chatModelPickerRef:empty,
        orderedChatModelOptions:[model],nativeChatModelOptions:[model],chatModelAccountSelections:{},
        selectedChatModelShortLabel:"Fixture",selectedChatModelTriggerShortLabel:"Fixture",chatModelTriggerLabel:"Fixture",
        chatModelTriggerTitle:"Fixture",nativePermissionPolicyReady:true,
        queuedPrompts:[],pendingAttachments:[],composerReferences:[],onChangeAgentPrompt:noop,
        onRunAgentLoop:(event,fast,context)=>{event.preventDefault();window.sent.push([id,context.executionContext,input.agentPrompt])}}
      input.onRunAgentLoop.forForm = prepare => event => {
        const prepared=prepare(event)
        if(prepared) input.onRunAgentLoop(event,prepared.fastMode,prepared.context)
      }
      const project=useCodevalancheComposerProjectContext(input,{push:noop})
      const options={input,composerFormRef,fileInputRef:empty,folderInputRef:empty,composerKeymap:{},slashCommandOptions:[],
        slashCommandMenuRef:empty,isNewConversationDraft:id!=="D",canSubmitPrompt:true,canSubmitComposerPrompt:()=>true,
        fastModeAvailability:{available:false},composerAttachmentAffordance:{enabled:true,disabledReason:null},fastModeEnabled:false}
      const actions=useCodevalancheStudioComposerSubmitActions({...options,...project})
      return <TooltipProvider><View {...options} referenceActions={{}} projectContextOwner={project} submitActions={actions}
        attachmentPreviewState={{}} composerBannerStack={[]} composerReferenceEntries={[]} filteredProjectWorkspaces={[]}
        projectPickerWorkspaces={[workspace]} runPlanHudView={{visible:false}} selectedChatModelBaseEffortLevels={[]}
        selectedChatModelEffortLevels={[]} selectedProjectLabel={workspace.name} showProjectPicker={id!=="D"} slashMenuCommands={[]}
        studioTranslator={translator} voiceDictation={{engine:{kind:"local"},voiceModePreferences:{}}}
        voiceFinishRef={empty} voiceModeReplyRef={empty} voiceModeOwnerId="fixture"/></TooltipProvider>
    }
    Promise.all([refreshCodevalancheSession(),refreshCodevalancheLocalization()]).then(()=>{
      publishCodevalancheStudioTaskOrder("C",[{id:"task",title:"Test layout"}])
      publishStudioEngineRunningWork({sessionScope:notificationSessionScope(),loaded:true,error:null,
        items:[{conversationId:"task",workspaceId:"C",liveness:"live",workspaceRoot:"C:/C/copy"}]})
      createRoot(document.getElementById("root")).render(<App/>)
    })
  ` } })
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const errors:string[]=[]
  page.on("pageerror",error=>errors.push(error.message))
  page.setDefaultTimeout(5000)
  const reads:string[]=[]
  await page.route("**/*",route=>{
    const url=new URL(route.request().url())
    if(url.href==="http://127.0.0.1/fixture") return route.fulfill({contentType:"text/html",body:'<div id="root"></div>'})
    if(url.pathname==="/api/codevalanche/auth/session") return route.fulfill({json:{ok:true,session:{tenantId:"test",userId:"user"}}})
    const id=/^\/api\/codevalanche\/workspaces\/([ABC])\/git$/u.exec(url.pathname)?.[1]
    if(!id || url.search!=="?view=branches") return route.abort()
    reads.push(id)
    return route.fulfill({json:{ok:true,branches:{branches:[],worktrees:["main","copy"].map(folder=>({
      path:"C:/"+id+"/"+folder,branch:"refs/heads/"+folder+"-"+id,headOid:"abc",
    }))}}})
  })
  await page.goto("http://127.0.0.1/fixture")
  await page.addScriptTag({type:"module",content:bundle.outputFiles[0]!.text})
  const picker=page.getByTestId("codevalanche-composer-environment-picker")
  await picker.waitFor().catch(e=>{throw Error(errors.join("\n")||String(e))})
  await picker.click()
  await page.getByText("copy-C",{exact:true}).waitFor()
  await page.getByText("Test layout",{exact:true}).waitFor()
  assert.equal(await page.getByRole("menuitemradio").count(),0)
  assert.equal(await page.getByText("New worktree",{exact:true}).count(),0)
  await page.keyboard.press("Escape")
  const send=page.locator('form button[type="submit"]')
  await send.click()
  const local={additionalFolderPaths:[],environment:null}
  const sent=()=>page.evaluate(()=>(window as any).sent)
  assert.deepEqual(await sent(),[["C",local,"Check"]])
  const recovery=page.getByTestId("manual-checkout-recovery")
  for(const [id,label] of [["A","C:/A/copy"],["B","review"],["A","C:/A/copy"]] as const){
    await page.evaluate(id=>(window as any).select(id),id)
    await recovery.getByText(label,{exact:true}).waitFor()
    await recovery.getByText("C:/"+id+"/main",{exact:true}).waitFor()
    assert.equal(await send.count(),0)
    const previous=await sent()
    await page.locator("form").evaluate(form=>(form as HTMLFormElement).requestSubmit())
    assert.deepEqual(await sent(),previous)
    await recovery.getByRole("button",{name:"Use project folder"}).click()
    await recovery.waitFor({state:"detached"})
    assert.deepEqual(await sent(),previous)
    assert.deepEqual(await page.evaluate(id=>(window as any).drafts[id].environment,id),
      id==="A" ? {kind:"existing-worktree",path:"C:/A/copy"} : {kind:"new-worktree",branch:"review",startPoint:"main"})
    await send.click()
    assert.deepEqual(await sent(),[...previous,[id,local,"Check"]])
  }
  await page.evaluate(()=>(window as any).select("D"))
  await recovery.getByText("C:/D/old",{exact:true}).waitFor()
  assert.equal(await picker.count(),0)
  await recovery.getByRole("button",{name:"Use project folder"}).click()
  await send.click()
  assert.deepEqual((await sent()).at(-1),["D",local,"Check"])
  assert.deepEqual(reads,["C","A","B"])
  assert.deepEqual(errors,[])
})
