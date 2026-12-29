// The Coordinator's card left the left bar, so a project's conversation is the only place that leads back to it. After a
// task was written and the project reopened, nothing on the screen named the Coordinator: the picker behind the title
// looks like plain text, and a summary missing at the reopen took even that away.
import assert from "node:assert/strict"
import test from "node:test"
import {chromium} from "@playwright/test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import {createRoot} from "react-dom/client"
import {buildCodevalancheStudioShellChrome} from "@/app/studio/_components/CodevalancheStudioShellChrome"
import {registerStudioMixProtection} from "@/app/studio/_components/codevalancheStudioMixProtection.ts"
import {createCodevalancheStudioSessionAutosaveView} from "@/app/studio/_components/CodevalancheStudioSessionAutosave"
import {CodevalancheStudioShellWorkspaceView as Workspace} from "@/app/studio/_components/CodevalancheStudioShellWorkspaceView"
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
  router:{push:href=>{window.opened.push(href)},refresh(){}},
  openConversation:row=>{window.opened.push("?conversationId="+row.id);return true},
  handleCodevalancheDesktopMenuAction:noop,openSettings:noop,setError:noop,setIsSettingsOpen:noop,
  renderSettingsDialog:()=>window.part("settings"),
}
window.opened=[];window.reports=[];window.asked=0
registerStudioMixProtection(()=>window.unfinished?"Discard edits?":null,()=>{window.asked++;return true})
window.part=name=>{
  if(name===window.fault) throw Error("synthetic "+name)
  return <span data-part={name}>{name}</span>
}
function App(){
  const [state,render]=React.useState({chat:"task",summary:true,rows:true})
  window.change=change=>render(prev=>({...prev,...change}))
  const project=state.summary?{...ws,coordinatorSummary:{coordinatorConversationId:"boss",waitingCount:0}}:ws
  const rows=state.rows?[{id:"task",title:"Plain task",workspaceId:"w",updatedAt:"2026-12-23T10:00:00.000Z"},{id:"boss",title:"Boss",workspaceId:"w",updatedAt:"2026-12-23T09:00:00.000Z",coordinatorIntent:true}]
    :[{id:"task",title:"Plain task",workspaceId:"w",updatedAt:"2026-12-23T10:00:00.000Z"}]
  const draft=state.chat==="draft-new"
  const all={...common,selectedWorkspace:project,workspaces:[project],conversationSummaries:rows,selectedConversationTitle:draft?"New conversation":"Plain task"}
  const chrome=buildCodevalancheStudioShellChrome({...all,selectedWorkspaceId:ws.id,selectedConversationId:state.chat,
    newBarEnabled:true,isConversationSidebarCollapsed:false,isConversationSidebarPresent:true})
  return <Workspace {...all} {...chrome} settingsSection="general" selectedConversationId={state.chat} isDraftConversation={draft} isOpeningConversation={false}
    isSettingsOpen={false} isCommandPaletteOpen isActivityAutomationsOpen setPendingWorkspaceNavigation={noop} selectedConversation={draft?null:rows.find(row=>row.id===state.chat)??null} effectiveSelectedConversationId={state.chat}/>
}
createRoot(document.getElementById("root")).render(<App/>)
window.__ready=true
`

test("a project's conversation and its new task always show the way back to the Coordinator", async t => {
  const ui="app/studio/_components/"
  const stubs:Record<string,string>={
    "components/ui/icons":CODEVALANCHE_ICON_STUB,
    "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime":"exports.useCodevalancheTextDirection=()=> 'ltr';exports.getCodevalancheLocalizationSnapshot=()=>({translator:{t:key=>key}})",
    "lib/codevalanche/errorReports/codevalancheErrorReports":"exports.recordCodevalancheError=e=>window.reports.push(e.code)",
    [ui+"CodevalancheStudioProjectTabBar"]:`
      const R=require("react")
      exports.useCodevalancheStudioNewBarEnabled=()=>true
      exports.CodevalancheStudioProjectTabBar=p=>R.createElement("nav",null,window.part("project-tabs"),p.desktopActions)`,
    [ui+"CodevalancheStudioNewProjectHost"]:'exports.CodevalancheStudioNewProjectHost=()=>window.part("new-project")',
    [ui+"CodevalancheStudioCoordinatorChatHeader"]:'exports.CodevalancheStudioCoordinatorChatHeader=p=>p.fallback',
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
    [ui+"codevalancheStudioHomeBoardsStore"]:"exports.useCodevalancheStudioHomeBoards=()=>({board:null});exports.closeCodevalancheStudioHomeBoard=()=>{}",
    [ui+"CodevalancheStudioHomeBoards"]:"exports.CODEVALANCHE_STUDIO_BOARD_SLOT_ID='board'",
    [ui+"useCodevalancheStudioAndroidPresence"]:"exports.useCodevalancheStudioAndroidPresence=()=>({})",
    [ui+"useCodevalancheStudioProjectWorker"]:"exports.useCodevalancheStudioProjectWorker=()=>({active:false})",
    [ui+"CodevalancheStudioPaneConversationPicker"]:"exports.useCodevalancheStudioPanePickerRows=()=>({rows:[],stateOf:()=>'idle'});exports.CodevalancheStudioPaneConversationPicker=p=>require('react').createElement('span',null,p.title)",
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
    [ui+"CodevalancheStudioShellLazyParts"]:`exports.CodevalancheDesktopWhatsNewGate=()=>null
      exports.CodevalancheStudioCommandPalette=p=>{window.palette=p.extraItems;return null}
      exports.CodevalancheStudioAutomationsDialog=p=>{window.automations=p;return null}`,
    [ui+"containers/AgentChatContainer"]:`
      const R=require('react')
      const {useCodevalancheStudioCoordinator}=require('@/app/studio/_components/codevalancheStudioCoordinatorContext')
      exports.AgentChatContainer=p=>{
        const coordinator=useCodevalancheStudioCoordinator()
        window.openProjectSettings=coordinator?.onSettings
        return R.createElement("div",{ref:p.composerHostRef,"data-codevalanche-chat-workspace":"w",
          "data-codevalanche-chat-conversation":p.conversationId},p.chatHeader,
          R.createElement("form",{id:"codevalanche-agent-composer"},R.createElement("textarea")),p.children({}))
      }`,
  }
  stubs[ui+"CodevalancheStudioPinnedActivitySummary"]="exports.CodevalancheStudioPinnedActivitySummary=()=>null"
  stubs[ui+"CodevalancheConversationOptionsMenu"]="exports.CodevalancheConversationOptionsMenu=()=>null"
  stubs[ui+"StudioProjectContextIndicator"]="exports.StudioProjectContextIndicator=()=>null"
  for(const name of ["CodevalancheStudioRunningWorkNotice","CodevalancheStudioMissingWorkspace","CodevalancheStudioSettingsDialog",
    "CodevalancheStudioSidebarResizeHandle","CodevalancheStudioSideChatPanel",
    "CodevalancheSessionSaveIndicator","CodevalancheStudioSnapshotRestoreDialog","CodevalancheSessionRecoveryPanel",
    "CodevalancheStudioProjectWorkerPanel"]) stubs[ui+name]="exports."+name+"=()=>null"
  const bundle=await buildCodevalancheChromiumBundle({
    entry, stubsByModule:stubs, stubsBySpec:{
      "next/navigation":"exports.useRouter=()=>({push(href){window.opened.push(href)}})",
      "next/dynamic":'module.exports=()=>p=>p.placement==="tabs"?window.part("desktop-actions"):null',
    },
  })
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const {page,errors}=await openCodevalancheChromiumBundle(t,bundle,{browser})
  const back=page.getByTestId("back-to-coordinator")
  const show=(state:object)=>page.evaluate(next=>(window as any).change(next),state)
  const comesBack=async()=>{
    await back.waitFor({timeout:3000})
    assert.equal((await back.innerText()).trim(),"Coordinator")
    await page.evaluate(()=>{(window as any).opened=[]})
    await back.click()
    assert.match(await page.evaluate(()=>(window as any).opened.at(-1)??location.search),/conversationId=boss/)
  }
  await comesBack()
  // Unfinished work keeps the conversation until the person answers.
  await page.evaluate(()=>{(window as any).opened=[];(window as any).unfinished=true})
  await back.click()
  assert.deepEqual(await page.evaluate(()=>[(window as any).asked,(window as any).opened]),[1,[]])
  const [asked,went]=await page.evaluate(()=>{
    const w=window as any
    const pick=(id:string)=>w.palette.find((item:any)=>item.id===id).onSelect()
    pick("project:w");pick("task:boss");pick("task:task")
    w.automations.onOpenConversation({workspaceId:"w",conversationId:"boss"})
    return [w.asked,w.opened]
  })
  assert.deepEqual([asked,went],[4,["?conversationId=task"]],"the palette and the second Automations window ask too; the open conversation needs no question")
  await page.evaluate(()=>{(window as any).unfinished=false})
  await show({summary:false,chat:"task"})
  await comesBack()
  await show({summary:true,rows:false,chat:"task"})
  await comesBack()
  await show({summary:true,rows:true,chat:"draft-new"})
  await comesBack()
  await show({chat:"boss"})
  await back.waitFor({state:"detached",timeout:3000})
  // A project without a Coordinator offers none.
  await show({summary:false,rows:false,chat:"task"})
  await page.getByText("Plain task").first().waitFor({timeout:3000})
  assert.equal(await back.count(),0)
  assert.deepEqual(errors,[])
})
