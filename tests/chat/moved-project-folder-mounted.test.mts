/**
 * 23 Dec 2026, on Windows with 1.1.90.5: the app was closed, the folder of the
 * open project was renamed, the app was opened again. The project's tab and the
 * project were gone and another project was on screen, without a word; choosing
 * the folder at its new place made a second, empty project.
 * The real bootstrap, tab bar and start screen over a fake engine that answers
 * what `a_project_whose_folder_was_renamed_stays_listed_...` in http_flow.rs proves.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const fixture = () => buildCodevalancheChromiumBundle({
  entry: `
import React from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap'
import {updateCodevalancheStudioProjectTabs,readCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore'
const f=window.fixture={params:new URLSearchParams(''),listeners:new Set(),posts:[],moved:true,picked:'C:/work/another'}
f.go=href=>{f.params=new URL(href,location.origin).searchParams;for(const listener of f.listeners)listener()}
f.tabs=()=>readCodevalancheStudioProjectTabs().tabs.map(tab=>tab.workspaceId)
const row=(id,name,rootDir)=>({id,name,slug:id,rootDir,tenantId:'tenant',ownerId:'user',createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z',templateId:'general_code_project',brief:''})
const site=()=>row('site','Site',f.moved?'C:/work/site':f.picked), other=row('other','Other','C:/work/other'), tasks={...row('tasks','Tasks','C:/app/tasks'),reservedRole:'tasks_home'}
const gone=()=>({...site(),folderProblem:'folder_unavailable'})
window.codevalancheDesktop={pickWorkspaceFolder:async()=>({ok:true,canceled:false,path:f.picked})}
window.fetch=async(input,init)=>{
  const url=new URL(String(input),location.origin), id=url.pathname.split('/')[4]
  if(url.pathname.includes('session-recovery'))return Response.json({ok:true,configured:true,plan:{session:{project:{workspaceId:'site'},conversationId:'old-chat'}}})
  if(url.pathname==='/api/codevalanche/workspaces'&&init?.method==='POST'){
    const body=JSON.parse(init.body);f.posts.push(body)
    if(f.refuses){const {code,error}=f.refuses;return Response.json({ok:false,code,error},{status:409})}
    // What a_yes_counts_only_for_the_folder_that_was_shown in http_flow.rs proves: a yes for the folder as it was shown.
    if(f.copies&&body.confirmFolder===f.copies)f.picked=body.rootDir
    else if(f.copies)return Response.json({ok:false,code:f.askCode||'folder_replaced',error:'This location now contains a different folder. Open the project from the list and choose its folder there.',folder:body.rootDir,confirmFolder:f.copies},{status:409})
    else if(body.rootDir!=='C:/work/renamed')return Response.json({ok:false,code:'folder_replaced',error:'This location now contains a different folder. Open the project from the list and choose its folder there.'},{status:409})
    f.moved=false;return Response.json({ok:true,existing:true,workspace:site()})
  }
  if(url.pathname==='/api/codevalanche/workspaces')return Response.json(f.moved?{ok:true,workspaces:[other,tasks],unavailableWorkspaces:[gone()]}:{ok:true,workspaces:[site(),other,tasks]})
  if(id==='site'&&f.moved)return Response.json({ok:false,code:'folder_unavailable',error:'This folder is no longer available. Restore it or choose its new location and try again.'},{status:409})
  if(url.pathname.endsWith('/conversations'))return Response.json({ok:true,conversations:[{id:id==='site'?'old-chat':'other-chat',title:'Chat',archived:false,updatedAt:'2026-12-01T00:00:00Z'}]})
  if(url.pathname.endsWith('/conversation'))return Response.json({ok:true,slice:{selectedConversationId:url.searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:id,entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[]}})
  if(url.pathname==='/api/codevalanche/workspaces/'+id)return Response.json({ok:true,workspace:id==='site'?site():other,studioModelPreference:null})
  return Response.json({ok:true,openActions:[],cards:[],ownerQuestions:[]})
}
updateCodevalancheStudioProjectTabs(()=>({tabs:[['site','Site','old-chat'],['other','Other','other-chat']].map(([workspaceId,name,conversationId])=>({workspaceId,name,conversationId})),closed:[],home:null}))
const root=createRoot(document.getElementById('root'))
flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>))
window.__ready=true
`,
  stubsBySpec: {
    "lucide-react": CODEVALANCHE_ICON_STUB,
    "next/dynamic": "module.exports=()=>()=>null",
    "next/navigation": `const React=require('react');const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={push:href=>window.fixture.go(href),replace:href=>window.fixture.go(href),refresh(){},back(){},forward(){},prefetch(){}};
      exports.useRouter=()=>React.useContext(AppRouterContext)||router;
      exports.useSearchParams=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.params,()=>window.fixture.params);
      exports.notFound=()=>null;`,
  },
  stubsByModule: {
    "app/studio/_components/CodevalancheStudioShell": `const React=require('react');
      const {CodevalancheStudioProjectTabBar:Bar}=require('@/app/studio/_components/CodevalancheStudioProjectTabBar');
      const {CodevalancheStudioShellEmptyState:Empty}=require('@/app/studio/_components/CodevalancheStudioShellEmptyState');
      const noop=()=>{};
      exports.CodevalancheStudioShell=props=>{
        const rail=props.workspaces.find(row=>row.reservedRole==='tasks_home');
        return React.createElement(React.Fragment,null,
          React.createElement(Bar,{workspaces:props.workspaces,selectedWorkspaceId:props.selected?.workspace.id??null,selectedConversationId:props.selected?.selectedConversationId??'draft-new',
            selectedConversationTitle:'Chat',sidebarCollapsed:false,onNavigateWorkspace:noop,desktopActions:null}),
          props.selected?React.createElement('output',null,props.selected.workspace.id+'/'+props.selected.selectedConversationId+'@'+props.selected.workspace.rootDir)
          :React.createElement(Empty,{selectedWorkspace:null,missingIdentity:props.missingIdentity,startRailWorkspace:rail,startRailConversations:[],startScreenInUse:true,workspaces:props.workspaces,
            sidebarWidth:240,getSidebarMaxWidth:()=>400,sidebarMinWidth:180,isConversationSidebarCollapsed:false,isConversationSidebarPresent:true,
            settingsWorkspace:null,isSettingsOpen:false,handleSettingsOpenChange:noop,setStartScreenInUse:noop,renderSettingsDialog:()=>null,startHarness:{state:'unknown'}}));
      };`,
    "app/studio/_components/CodevalancheStudioConversationSidebar": `const React=require('react');const {createPortal}=require('react-dom');
      const {useCodevalancheStudioHomeBoards,CODEVALANCHE_STUDIO_BOARD_SLOT_ID}=require('@/app/studio/_components/codevalancheStudioHomeBoardsStore');
      exports.CodevalancheStudioConversationSidebar=()=>{const {board}=useCodevalancheStudioHomeBoards();const [slot,setSlot]=React.useState(null);
        React.useEffect(()=>setSlot(document.getElementById(CODEVALANCHE_STUDIO_BOARD_SLOT_ID)),[board]);
        return React.createElement('nav',{'data-testid':'rail'},'Tasks',board&&slot?createPortal(React.createElement('section',{'data-testid':'board'},board),slot):null)};`,
    "app/studio/_components/CodevalancheStudioSettingsDialog": "exports.CodevalancheStudioSettingsDialog=()=>null",
    "app/studio/_components/CodevalancheStudioRunningWorkNotice": "exports.CodevalancheStudioRunningWorkNotice=()=>null",
    "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
    "app/studio/_components/useCodevalancheRunningWork": "exports.useCodevalancheRunningWork=()=>({items:[]})",
    "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
    "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
    "app/studio/_components/AgentActivity": "exports.AgentActivity=()=>null",
    "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
    "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
    "lib/codevalanche/session/useCodevalancheSession": "const session={session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false};exports.useCodevalancheSession=()=>session;",
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr'",
    "app/studio/_components/boot/CodevalancheStudioBootGate": "const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;",
  },
})

test("a start whose project's folder was renamed says so, keeps the project, and opens it again from its new place", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(8000)
  const state = <T,>(read: string) => page.evaluate(source => new Function("f", `return ${source}`)((window as any).fixture), read) as Promise<T>
  const card = page.getByTestId("project-folder-missing")
  await card.waitFor()
  assert.match(await card.innerText(), /Site: Project folder is missing\s+This folder is no longer available\. Restore it or choose its new location and try again\.\s+C:\/work\/site/u)
  assert.deepEqual(await state("f.tabs()"), ["site", "other"], "its tab stays")
  assert.equal(await page.getByRole("tab", { name: "Site: Project folder is missing" }).count(), 1)

  // The other projects stay one click away, and so does this one.
  await page.getByTestId("rail").waitFor()
  await page.getByTestId("project-tab-home").click()
  await page.getByTestId("board").filter({ hasText: "projects" }).waitFor()
  await page.getByRole("tab", { name: "Other" }).click()
  await page.locator("output", { hasText: "other/other-chat" }).waitFor()
  await page.getByRole("tab", { name: "Site: Project folder is missing" }).click()
  await card.waitFor()

  // A folder that is not the project's is refused, whatever its name, and nothing is made or opened.
  await page.getByTestId("project-folder-choose").click()
  await card.getByRole("alert").waitFor()
  assert.equal(await card.getByRole("alert").innerText(), "That is not this project's folder. Choose the folder you moved or renamed.")

  await state("f.picked='C:/work/renamed'")
  await page.getByTestId("project-folder-choose").click()
  await page.locator("output", { hasText: "site/old-chat@C:/work/renamed" }).waitFor()
  assert.deepEqual((await state<Record<string, unknown>[]>("f.posts")).map(({ name, rootDir, restoreWorkspaceId, startRequestId }) => ({ name, rootDir, restoreWorkspaceId, startRequestId })), [
    { name: "Site", rootDir: "C:/work/another", restoreWorkspaceId: "site", startRequestId: undefined },
    { name: "Site", rootDir: "C:/work/renamed", restoreWorkspaceId: "site", startRequestId: undefined },
  ])
  assert.equal(await page.getByRole("tab", { name: "Site", exact: true }).count(), 1, "the tab no longer says that the folder is missing")
  assert.deepEqual(await state("f.tabs()"), ["site", "other"])
  assert.deepEqual(errors, [])
})

// N114, 24 Dec 2026: a copy, a backup put back or a project on another disk was refused for good.
test("another folder is used for the project only after a yes to the question that names both, asked again when the folder changed", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(8000)
  const run = (source: string) => page.evaluate(source => new Function("f", source)((window as any).fixture), source)
  const posts = () => page.evaluate(() => (window as any).fixture.posts.map((body: any) => [body.rootDir, body.restoreWorkspaceId, body.confirmFolder])) as Promise<unknown[]>
  const card = page.getByTestId("project-folder-missing"), question = page.getByTestId("project-folder-question")
  await card.waitFor()
  await run("f.copies='first'; f.picked='D:/backup/site'")
  await page.getByTestId("project-folder-choose").click()
  await question.waitFor()
  const text = await question.innerText()
  assert.match(text, /not the same folder as before; it may be a copy\. Use it for “Site”\?/u)
  assert.match(text, /D:\/backup\/site/u)
  assert.match(text, /conversations of the project stay\. Earlier changes can no longer be undone\./u)
  assert.doesNotMatch(await card.innerText(), /remove/iu)

  await question.getByRole("button", { name: "Cancel" }).click()
  await question.waitFor({ state: "detached" })
  assert.deepEqual(await posts(), [["D:/backup/site", "site", undefined]], "nothing is sent without a yes")

  await page.getByTestId("project-folder-choose").click()
  await question.waitFor()
  await run("f.copies='second'")
  await question.getByRole("button", { name: "Use this folder" }).click()
  await page.waitForFunction(() => (window as any).fixture.posts.length === 3)
  await question.waitFor()
  assert.equal(await page.locator("output").count(), 0, "a folder changed meanwhile is asked about again")
  await question.getByRole("button", { name: "Use this folder" }).click()
  await page.locator("output", { hasText: "site/old-chat@D:/backup/site" }).waitFor()
  assert.deepEqual((await posts()).slice(2), [["D:/backup/site", "site", "first"], ["D:/backup/site", "site", "second"]])
  assert.deepEqual(errors, [])
})

// a_lost_project_with_an_unknown_folder_in_its_old_place_... in project_folder_identity.rs: the screen only refreshed.
test("a project whose link is lost asks the same question when an unknown folder stands in its old place", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(8000)
  const question = page.getByTestId("project-folder-question")
  await page.getByTestId("project-folder-missing").waitFor()
  await page.evaluate(() => Object.assign((window as any).fixture, { copies: "yes", askCode: "folder_in_place", picked: "D:/moved/site" }))
  await page.getByTestId("project-folder-choose").click()
  await question.waitFor()
  assert.match(await question.innerText(), /Use it for “Site”\?[\s\S]*D:\/moved\/site/u)
  await question.getByRole("button", { name: "Use this folder" }).click()
  await page.locator("output", { hasText: "site/old-chat@D:/moved/site" }).waitFor()
  assert.deepEqual(errors, [])
})

test("a folder of another project is refused in words and asks nothing", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(8000)
  const card = page.getByTestId("project-folder-missing")
  await card.waitFor()
  await page.evaluate(() => { (window as any).fixture.refuses = { code: "folder_of_other_project", error: "folder_of_other_project" } })
  await page.getByTestId("project-folder-choose").click()
  await card.getByRole("alert").waitFor()
  assert.equal(await card.getByRole("alert").innerText(), "This folder belongs to another project. Choose a different folder.")
  assert.equal(await page.getByTestId("project-folder-question").count(), 0)
  assert.deepEqual(errors, [])
})

test("opening a folder tells the engine that it may be a moved project's own folder; a project without a folder does not", async t => {
  const { createCodevalancheStudioWorkspaceOnce } = await import("../../app/studio/_components/codevalancheStudioWorkspaceCreateOnce.ts")
  const sent: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true }) })
  await createCodevalancheStudioWorkspaceOnce({ name: "site", rootDir: "C:/work/renamed" })
  await createCodevalancheStudioWorkspaceOnce({ name: "New project" })
  assert.deepEqual(sent.map(body => body.reopen), [true, undefined])
})
