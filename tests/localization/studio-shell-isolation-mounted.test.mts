// P17. Exercise the real chrome builder, workspace mount and Coordinator provider.
// A draft in the chat slot must survive all the independent pieces around it.
import assert from "node:assert/strict"
import test from "node:test"
import {chromium} from "playwright"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import {createRoot} from "react-dom/client"
import {buildCodevalancheStudioShellChrome} from "@/app/studio/_components/CodevalancheStudioShellChrome"
import {createCodevalancheStudioSessionAutosaveView} from "@/app/studio/_components/CodevalancheStudioSessionAutosave"
import {CodevalancheStudioShellWorkspaceView as Workspace} from "@/app/studio/_components/CodevalancheStudioShellWorkspaceView"
import {CodevalancheStudioPanelBoundary as Boundary} from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
const owner={tenantId:"t",userId:"u"}
const ws={id:"w",name:"Synthetic",rootDir:"/synthetic",tenantId:"t",ownerId:"u"}
const workspaces=[ws]
const noop=()=>{}
const panes={layout:{focusOrder:[],maximized:null},openKinds:[],narrow:false,anyOpen:false,open:noop,close:noop,restore:noop,toggle:noop}
const common={
  workspaces,selectedWorkspace:ws,selected:null,serverSelected:null,conversationSummaries:[],
  visibleConversationTransientStates:{},
  conversationHistoryLoad:{status:"complete",olderRemaining:0},conversationStoreRef:{current:{entries:new Map()}},
  conversationRevisions:new Map(),conversationSubject:owner,composerDraftStorageSubject:owner,
  selectedConversationTitle:"Synthetic",isDraftConversation:false,sidebarWidth:260,sidebarMinWidth:220,
  isResizingSidebar:false,getSidebarMaxWidth:()=>400,sideChatAttention:{unread:new Set(),running:false},
  changedFileCount:0,sessionRecovery:{notice:{visible:false}},sessionAutosaveView:createCodevalancheStudioSessionAutosaveView(),
  previewController:{state:{session:null}},fileEditorController:{},sideChat:{},durabilitySnapshotRestore:{},panes,
  isActivityAutomationsOpen:false,isCommandPaletteOpen:false,isSettingsOpen:true,composerHostRef:{current:null},
  handleCodevalancheDesktopMenuAction:noop,openSettings:noop,setError:noop,setIsSettingsOpen:noop,
  renderSettingsDialog:()=>window.part("settings"),
}
window.reports=[]
window.part=name=>{
  if(name===window.fault) throw Error("synthetic "+name)
  return <span data-part={name}>{name}</span>
}
function App(){
  const [state,render]=React.useState({fault:"",chat:"one",section:"general"})
  window.change=change=>render(prev=>({...prev,...change}))
  window.fault=state.fault
  const chrome=buildCodevalancheStudioShellChrome({...common,selectedWorkspaceId:ws.id,selectedConversationId:state.chat,
    newBarEnabled:true,isConversationSidebarCollapsed:false,isConversationSidebarPresent:true})
  return <Boundary name="route">
    {chrome.projectTabBar}{chrome.newProjectHost}
    <Workspace {...common} {...chrome} settingsSection={state.section} selectedConversationId={state.chat}
      isDraftConversation={state.chat==="draft-new"} isOpeningConversation={!!state.pending}
      isSettingsOpen={state.settingsOpen??true} setPendingWorkspaceNavigation={noop}
      selectedConversation={{id:state.chat,coordinatorIntent:true}} effectiveSelectedConversationId={state.chat}/>
  </Boundary>
}
createRoot(document.getElementById("root")).render(<App/>)
window.__ready=true
`

test("P17: project navigation, Coordinator windows and header fail independently", async t => {
  const ui="app/studio/_components/"
  const stubs:Record<string,string>={
    "components/ui/icons":CODEVALANCHE_ICON_STUB,
    "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime":"exports.useCodevalancheTextDirection=()=> 'ltr'",
    "lib/codevalanche/errorReports/codevalancheErrorReports":"exports.recordCodevalancheError=e=>window.reports.push(e.code)",
    [ui+"CodevalancheStudioProjectTabBar"]:`
      const R=require("react")
      exports.useCodevalancheStudioNewBarEnabled=()=>true
      exports.CodevalancheStudioProjectTabBar=p=>R.createElement("nav",null,window.part("project-tabs"),p.desktopActions)`,
    [ui+"CodevalancheStudioNewProjectHost"]:'exports.CodevalancheStudioNewProjectHost=()=>window.part("new-project")',
    [ui+"CodevalancheStudioCoordinatorChatHeader"]:'exports.CodevalancheStudioCoordinatorChatHeader=()=>window.part("chat-header")',
    [ui+"CodevalancheStudioConversationSidebar"]:`
      exports.CodevalancheStudioConversationSidebar=p=>{
        window.requestNewTask=()=>p.onNavigateWorkspace({workspaceId:"w",conversationId:"draft-new"})
        return window.part("sidebar")
      }`,
    [ui+"CodevalancheStudioPaneWorkspace"]:'exports.CodevalancheStudioPaneWorkspace=p=>[p.children,p.bar]',
    [ui+"CodevalancheStudioPaneBar"]:'exports.CodevalancheStudioPaneBar=p=>p.footer',
    [ui+"CodevalancheSubscriptionRings"]:'exports.CodevalancheSubscriptionRings=()=>window.part("subscriptions")',
    [ui+"CodevalancheStudioArtifactsContext"]:"exports.CodevalancheStudioArtifactsProvider=p=>p.children",
    [ui+"CodevalancheStudioDecisionsPopover"]:"exports.CodevalancheStudioDecisionsHeaderProvider=p=>p.children",
    [ui+"codevalancheStudioHomeBoardsStore"]:"exports.useCodevalancheStudioHomeBoards=()=>({board:null})",
    [ui+"CodevalancheStudioHomeBoards"]:"exports.CODEVALANCHE_STUDIO_BOARD_SLOT_ID='board'",
    [ui+"useCodevalancheStudioAndroidPresence"]:"exports.useCodevalancheStudioAndroidPresence=()=>({})",
    [ui+"useCodevalancheStudioProjectWorker"]:"exports.useCodevalancheStudioProjectWorker=()=>({active:false})",
    [ui+"CodevalancheStudioPaneConversationPicker"]:"exports.useCodevalancheStudioPanePickerRows=()=>({})",
    [ui+"useCodevalancheStudioProjectsAttention"]:"exports.useCodevalancheStudioProjectsAttention=()=>null",
    [ui+"useCodevalancheStudioProjectsViews"]:"exports.useCodevalancheStudioProjectsViews=()=>({snapshot:null,refresh(){}})",
    [ui+"useCodevalancheStudioProjectDecisions"]:`exports.useCodevalancheStudioProjectDecisions=()=>{window.part("project-team")
      return {waiting:[],waitingConversationIds:[],running:[],ownerApprovals:null,refreshOverview(){}}}`,
    [ui+"useCodevalancheStudioProjectsNotifications"]:"exports.useCodevalancheStudioProjectsNotifications=()=>{}",
    [ui+"project-settings/CodevalancheStudioProjectSettingsWindow"]:'exports.CodevalancheStudioProjectSettingsWindow=()=>window.part("project-settings")',
    [ui+"CodevalancheStudioAgentWindowCoordinator"]:"exports.CodevalancheStudioAgentWindowCoordinatorProvider=p=>p.children",
    [ui+"CodevalancheStudioPaneHost"]:"exports.CodevalancheStudioPaneHost=()=>null",
    [ui+"useCodevalancheStudioBrowserAgentActivity"]:"exports.readCodevalancheStudioBrowserAgentTabFocus=()=>null",
    [ui+"CodevalancheStudioPaneContent"]:"exports.CodevalancheStudioPaneContent=()=>null",
    [ui+"CodevalancheStudioShellLazyParts"]:"exports.CodevalancheDesktopWhatsNewGate=()=>null",
    [ui+"containers/AgentChatContainer"]:`
      const R=require('react')
      const {useCodevalancheStudioCoordinator}=require('@/app/studio/_components/codevalancheStudioCoordinatorContext')
      exports.AgentChatContainer=p=>{
        const coordinator=useCodevalancheStudioCoordinator()
        window.openProjectSettings=coordinator.onSettings
        return R.createElement("div",{ref:p.composerHostRef,"data-codevalanche-chat-workspace":"w",
          "data-codevalanche-chat-conversation":p.conversationId},p.chatHeader,
          R.createElement("form",{id:"codevalanche-agent-composer"},R.createElement("textarea")),p.children({}))
      }`,
  }
  for(const name of ["CodevalancheStudioRunningWorkNotice","CodevalancheStudioMissingWorkspace","CodevalancheStudioSettingsDialog",
    "CodevalancheStudioSidebarResizeHandle","CodevalancheStudioShellChatHeader","CodevalancheStudioSideChatPanel",
    "CodevalancheSessionSaveIndicator","CodevalancheStudioSnapshotRestoreDialog","CodevalancheSessionRecoveryPanel",
    "CodevalancheStudioProjectWorkerPanel"]) stubs[ui+name]="exports."+name+"=()=>null"
  const bundle=await buildCodevalancheChromiumBundle({
    entry, stubsByModule:stubs, stubsBySpec:{
      "next/navigation":"exports.useRouter=()=>({push(){}})",
      "next/dynamic":'module.exports=()=>p=>p.placement==="tabs"?window.part("desktop-actions"):null',
    },
  })
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  await t.test("New task hands the caret to the confirmed composer only once and respects other focus", async child=>{
    const {page,errors}=await openCodevalancheChromiumBundle(child,bundle,{browser})
    child.after(()=>page.context().close())
    const draft=page.locator("textarea")
    await draft.waitFor()
    const show=async(chat:string,pending=false)=>{
      await page.evaluate(state=>(window as any).change(state),{chat,pending,settingsOpen:false})
      await page.waitForFunction(({chat,pending})=>{
        const box=document.querySelector("textarea")
        return box?.closest("[data-codevalanche-chat-conversation]")?.getAttribute("data-codevalanche-chat-conversation")===chat &&
          !!box.closest("[inert]")===pending
      },{chat,pending},{timeout:3000})
    }
    const start=async()=>{
      await page.evaluate(()=>(window as any).requestNewTask())
      await show("one",true)
      assert.equal(await draft.evaluate(el=>el===document.activeElement),false)
    }
    await show("one")
    await start()
    await show("draft-new")
    await page.keyboard.type("6789")
    assert.equal(await draft.inputValue(),"6789")
    await draft.blur()
    await show("one")
    await start()
    await page.evaluate(()=>document.body.appendChild(document.createElement("input")).focus())
    await show("draft-new")
    assert.equal(await page.evaluate(()=>document.activeElement?.tagName),"INPUT")
    await page.evaluate(()=>(document.activeElement as HTMLElement)?.blur())
    await show("one")
    await start()
    await show("one")
    await show("draft-new")
    assert.equal(await draft.evaluate(el=>el===document.activeElement),false)
    assert.deepEqual(errors,[])
  })
  await t.test("project-team: a project that cannot be summed up leaves the conversation and its draft", async child=>{
    const {page,errors}=await openCodevalancheChromiumBundle(child,bundle,{browser})
    child.after(()=>page.context().close())
    page.setDefaultTimeout(5000)
    const draft=page.locator("textarea")
    await draft.fill("typing")
    await page.evaluate(()=>(window as any).change({fault:"project-team"}))
    await page.locator('[data-panel-error="project-team"]').waitFor()
    assert.equal(await draft.inputValue(),"typing")
    await page.evaluate(()=>(window as any).change({fault:""}))
    await page.locator('[data-panel-error="project-team"]').getByRole("button").click()
    await page.locator("[data-panel-error]").waitFor({state:"detached"})
    assert.deepEqual(errors.filter(e=>!e.includes("synthetic project-team")),[])
  })
  for(const name of ["project-tabs","desktop-actions","new-project","chat-header","subscriptions","settings","project-settings"]) {
    await t.test(name, async child => {
      const {page,errors}=await openCodevalancheChromiumBundle(child,bundle,{browser})
      child.after(()=>page.context().close())
      page.setDefaultTimeout(5000)
      const change=(state:object)=>page.evaluate(input=>(window as any).change(input),state)
      if(name==="project-settings") await page.evaluate(()=>(window as any).openProjectSettings("general"))
      const target=page.locator(`[data-part="${name}"]`)
      await target.waitFor().catch(e=>{throw Error(errors.join("\n")||String(e))})
      const draft=page.locator("textarea")
      await draft.fill("typing")
      await draft.evaluate(el=>{(window as any).original=el})
      await change({fault:name})
      const fallback=page.locator("[data-panel-error]")
      await fallback.first().waitFor()
      assert.equal(await fallback.getAttribute("data-panel-error"),name)
      assert.equal(await draft.evaluate(el=>el===document.activeElement && el===(window as any).original),true)
      await page.keyboard.type(" here")
      assert.equal(await draft.inputValue(),"typing here")
      if(name==="settings") await change({fault:"",section:"providers"})
      else if(name==="chat-header") await change({fault:"",chat:"two"})
      else if(name==="project-settings") {
        await change({fault:""})
        await page.evaluate(()=>(window as any).openProjectSettings("memory"))
      } else {
        await change({fault:""})
        await fallback.getByRole("button").click()
      }
      await target.waitFor()
      assert.equal(await fallback.count(),0)
      assert.equal(await draft.inputValue(),"typing here")
      assert.deepEqual(await page.evaluate(()=>(window as any).reports),["SCREEN_CRASHED"])
      assert.deepEqual(errors.filter(e=>!e.includes("synthetic "+name)),[])
    })
  }
})
