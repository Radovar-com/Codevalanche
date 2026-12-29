// P17. Mount the actual ChatPanel, ComposerView, editor row and both boundaries.
// Only the adjacent widgets throw. The existing per-conversation owner is in memory.
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import test from "node:test"
import {chromium} from "playwright"
import ts from "typescript"
import {buildPanelBundle} from "../_helpers/repair-r09/L2/_harness/panelBundle.mts"
import {panelEntrySource} from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"

function compile(fileName:string) {
  return ts.transpileModule(readFileSync(fileName, "utf8"), {
    fileName, compilerOptions:{jsx:ts.JsxEmit.ReactJSX, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022, esModuleInterop:true},
  }).outputText
}

const cases = [
  ["backdrop","./CodevalancheStudioVisualPicker","ConversationBackdrop"],
  ["connected-services","./ConnectedServiceConversation","ConnectedServiceConversation"],
  ["project-links","./CodevalancheStudioProjectsAgentLinks.tsx","CodevalancheStudioProjectsAgentLinks"],
  ["continue-local","./CodevalancheStudioContinueLocalOffer","CodevalancheStudioContinueLocalOffer"],
  ["continue-alternate","./CodevalancheStudioContinueAlternateModelOffer","CodevalancheStudioContinueAlternateModelOffer"],
  ["quota-recovery","./CodevalancheQuotaRecoveryRow","CodevalancheQuotaRecoveryRow"],
  ["plan-ready","./CodevalanchePlanReadyRow","CodevalanchePlanReadyRow"],
  ["conversation-links","./CodevalancheConversationLinkChip","CodevalancheComposerConversationLinks"],
  ["agent-bands","./CodevalancheStudioAgentBands.tsx","CodevalancheStudioAgentBands"],
  ["coordinator-finished","./CodevalancheStudioCoordinatorNotices.tsx","CodevalancheStudioCoordinatorFinishedBar"],
  ["composer-notices","./CodevalancheStudioComposerBannerStack","CodevalancheStudioComposerBannerStack"],
  ["attachment-preview","./CodevalancheStudioChatAttachmentPreviewDialog","CodevalancheStudioChatAttachmentPreviewDialog"],
  ["add-menu","./CodevalancheStudioChatComposerAttachments","CodevalancheStudioComposerAddMenu"],
  ["github-task","./CodevalancheGithubTaskCard","CodevalancheGithubTaskCard"],
] as const

test("P17: a widget failure, repeated typing and retry preserve the real editor, caret and draft", async t => {
  const modules: Record<string,string> = {
    "./codevalancheStudioNewTaskFolderActions":compile("app/studio/_components/codevalancheStudioNewTaskFolderActions.ts"),
    "./useCodevalancheStudioNewTaskScreen":compile("app/studio/_components/useCodevalancheStudioNewTaskScreen.ts"),
    "../generated/contracts/workspace-routes/index.ts":compile("lib/generated/contracts/workspace-routes/index.ts"),
    "@/lib/client-runtime/codevalancheRouteRequest": "module.exports=require('../../../lib/client-runtime/codevalancheRouteRequest.ts')",
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts":"module.exports=require('../../../lib/client-runtime/codevalancheRouteRequest.ts')",
    "../../../lib/generated/contracts/workspace-routes/index.ts":"module.exports=require('../generated/contracts/workspace-routes/index.ts')",
    "./codevalancheStudioPageHeartbeatModel.ts":compile("app/studio/_components/codevalancheStudioPageHeartbeatModel.ts"),
    "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts":compile("lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"),
    "./codevalancheStudioComposerBannerStackModel":"exports.buildCodevalancheStudioComposerBannerStack=()=>[{}]",
    "./useCodevalancheChatAttachmentPreview":`
      exports.useCodevalancheChatAttachmentPreviewState=()=>({
        previewAttachment:{localId:"one",previewUrl:"data:,fixture"},attachmentPreviewZoom:1,
        openAttachmentPreview(){},closeAttachmentPreview(){},adjustAttachmentPreviewZoom(){}
      })
      exports.useCodevalancheChatAttachmentPreviewLifecycle=()=>{}
    `,
    "./codevalancheStudioProjectKind.ts": "exports.useCodevalancheStudioProjectSetup = () => null;",
    "./CodevalancheStudioComposerStartPage": compile("app/studio/_components/CodevalancheStudioComposerStartPage.tsx"),
    "./studioCreativeDock": compile("app/studio/_components/studioCreativeDock.ts"),
    "./codevalancheStudioPlanImplementation.ts": "exports.resolveCodevalancheStudioPlanImplementationOffer=()=>({})",
    "./CodevalancheStudioChatTranscriptView": "exports.CodevalancheStudioChatTranscriptView=()=>null",
    "./CodevalancheStudioPanelBoundary":compile("app/studio/_components/CodevalancheStudioPanelBoundary.tsx"),
    "@/components/ui/panel-error-boundary":compile("components/ui/panel-error-boundary.tsx"),
    "./banner":"module.exports=require('@/components/ui/banner')",
    "./button":"module.exports=require('@/components/ui/button')",
    "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts":"exports.recordCodevalancheError=e=>window.reports.push(e.code)",
    "@/lib/localization/codevalancheStudioLocalization":`
      const t=key=>key
      exports.translateCodevalancheStudio=t
      exports.translateCodevalancheStudioMessage=m=>m.key
      exports.useCodevalancheStudioLocalization=()=>({t,translator:{t,has:()=>false}})
    `,
  }
  for(const [name,path,symbol] of cases) modules[path]=`
    const React=require('react')
    exports.${symbol}=function Widget(){
      const [,refresh]=React.useReducer(n=>n+1,0)
      window.trigger["${name}"]=refresh
      React.useLayoutEffect(()=>{
        if(window.effectFaults?.includes("${name}")) throw Error("synthetic ${name}")
      })
      if(window.fault==="${name}") throw Error("synthetic ${name}")
      return React.createElement("span",{"data-part":"${name}"})
    }`
  modules["./CodevalancheStudioChatComposerAttachments"]+=`
    exports.CodevalancheStudioChatPendingAttachments=exports.CodevalancheStudioComposerReferenceChips=
    exports.CodevalancheStudioComposerReferenceMenu=exports.CodevalancheStudioComposerModelNotice=()=>null
  `
  modules["./CodevalancheStudioComposerEditorRowView"]=compile("app/studio/_components/CodevalancheStudioComposerEditorRowView.tsx")+`
    const Row=exports.CodevalancheStudioComposerEditorRow
    exports.CodevalancheStudioComposerEditorRow=props=>{
      if(!window.fixed && props.input.agentPrompt.includes("!"))throw Error("synthetic editor")
      return require("react").createElement(Row,props)
    }
  `
  const entry = panelEntrySource().replace("usageLimitWarning: null", 'continueAlternateModel: {}, usageLimitWarning: {severity:"reached"}')
  const script=await buildPanelBundle({modules,entry:"window.trigger={};window.reports=[];"+entry})
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  const errors:string[]=[]
  page.on("pageerror", e=>errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.route("**/*",route=>route.request().isNavigationRequest()
    ? route.fulfill({contentType:"text/html",body:'<div id="root"></div>'})
    : route.fulfill({json:{}}))
  for(const [name] of cases) await t.test(name, async () => {
    await page.goto("http://p17.test/")
    await page.addScriptTag({content:script})
    const editor=page.locator("textarea").first()
    await editor.waitFor()
      .catch(e=>{throw Error(errors.join("\n")||String(e))})
    await editor.pressSequentially("aZ")
    await page.keyboard.press("ArrowLeft")
    await editor.evaluate(el=>{(window as any).original=el})
    const fallback=page.locator("[data-panel-error]")
    assert.equal(await page.locator(`[data-part="${name}"]`).count(),1,name)
    await page.evaluate(part=>{const w=window as any; w.fault=part; w.trigger[part]()},name)
    await page.waitForFunction(()=>!!document.querySelector("[data-panel-error]")||!document.querySelector("textarea"))
    assert.deepEqual(await fallback.evaluateAll(nodes=>nodes.map(n=>n.getAttribute("data-panel-error"))),[name],name)
    assert.equal(await editor.evaluate(el=>el===document.activeElement && el===(window as any).original),true,name)
    await page.keyboard.type(" words")
    const expected="a words"
    assert.equal(await editor.inputValue(),expected+"Z")
    assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts.draft),expected+"Z")
    assert.deepEqual(await page.evaluate(()=>(window as any).reports),["SCREEN_CRASHED"])
    await page.evaluate(()=>{(window as any).fault=""})
    if(name==="quota-recovery") {
      // Changing model is itself a recovery path. The current draft must not move.
      await page.evaluate(()=>(window as any).__panel.selectModel("codex:gpt-b"))
    } else if(name==="backdrop") {
      await page.evaluate(()=>(window as any).__panel.switchTo("conv-B"))
      await fallback.waitFor({state:"detached"})
      assert.equal(await editor.inputValue(), "")
      await editor.pressSequentially("other")
      await page.evaluate(()=>(window as any).__panel.switchTo("draft"))
      await page.waitForFunction(()=>document.querySelector("textarea")?.value==="a wordsZ")
      assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts["conv-B"]), "other")
    } else {
      await fallback.getByRole("button").click()
    }
    await fallback.waitFor({state:"detached"})
    assert.equal(await editor.inputValue(),expected+"Z")
    assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts.draft),expected+"Z")
    assert.equal(await page.locator(`[data-part="${name}"]`).count(),1)
    if(name!=="backdrop") assert.equal(await editor.evaluate(el=>el===(window as any).original),true)
    assert.deepEqual(await page.evaluate(()=>(window as any).__panel.read().runs),[])
  })
  await t.test("two adjacent layout effects can fail on the same keystroke and recover one at a time", async()=>{
    await page.goto("http://p17.test/")
    await page.addScriptTag({content:script})
    const editor=page.locator("textarea").first()
    await editor.pressSequentially("aZ")
    await editor.press("ArrowLeft")
    await editor.evaluate(el=>{
      const w=window as any
      w.original=el
      w.effectFaults=["project-links","composer-notices"]
    })
    await page.keyboard.type("#")
    assert.equal(await page.evaluate(()=>(window as any).original.isConnected),true,"the failed effects detached the editor")
    const failed=page.locator("[data-panel-error]")
    assert.deepEqual(await failed.evaluateAll(nodes=>nodes.map(el=>el.getAttribute("data-panel-error")).sort()),
      ["composer-notices","project-links"])
    assert.equal(await editor.evaluate(el=>el===document.activeElement && el===(window as any).original),true)
    await page.keyboard.type("keep")
    assert.equal(await editor.inputValue(),"a#keepZ")
    const failures=async()=>page.evaluate(()=>(window as any).reports.length)
    assert.equal(await failures(),2)
    for (const [part,remaining] of [["project-links",1],["composer-notices",0]] as const) {
      await page.evaluate(name=>{
        const w=window as any
        w.effectFaults=w.effectFaults.filter((item:string)=>item!==name)
      },part)
      await page.locator(`[data-panel-error="${part}"]`).getByRole("button").click()
      await page.locator(`[data-part="${part}"]`).waitFor({state:"attached"})
      assert.equal(await failed.count(),remaining)
      assert.equal(await failures(),2)
      assert.equal(await editor.evaluate(el=>el===(window as any).original),true)
      assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts.draft),"a#keepZ")
    }
    assert.deepEqual(await page.evaluate(()=>(window as any).__panel.read().runs),[])
  })
  await t.test("the editor itself can fail and recover at the latest insertion point",async()=>{
    await page.goto("http://p17.test/")
    await page.addScriptTag({content:script})
    const editor=page.locator("textarea").first()
    await editor.pressSequentially("aZ")
    await editor.press("ArrowLeft")
    await page.keyboard.type("!")
    const failed=page.locator('[data-panel-error="composer"]')
    await failed.waitFor()
    assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts.draft),"a!Z")
    await failed.getByRole("button").click()
    await page.waitForFunction(()=>(window as any).reports.length===2)
    await page.evaluate(()=>{(window as any).fixed=true})
    await failed.getByRole("button").click()
    await editor.waitFor()
    assert.equal(await editor.inputValue(),"a!Z")
    assert.equal(await editor.evaluate(el=>document.activeElement===el),true)
    await page.keyboard.type("more")
    assert.equal(await editor.inputValue(),"a!moreZ")
    assert.equal(await page.evaluate(()=>(window as any).__panel.read().prompts.draft),"a!moreZ")
    assert.deepEqual(await page.evaluate(()=>(window as any).__panel.read().runs),[])
    assert.deepEqual(await page.evaluate(()=>(window as any).reports),["SCREEN_CRASHED","SCREEN_CRASHED"])
  })
  assert.deepEqual(errors.filter(e=>e!=="synthetic editor" && !cases.some(([name])=>e==="synthetic "+name)),[])
})
