import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import { motionRegressionCss } from '../_helpers/codevalancheMotionRegression.mts'

test('Tasks board: Archived chats leaves the focused project and opens the archive, never toggles it shut', async t => {
 const bundle=await buildCodevalancheChromiumBundle({entry:`
 import React,{useEffect,useState} from 'react';import {createRoot} from 'react-dom/client';
 import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar';
 import {CodevalancheStudioSidebarListsView} from '@/app/studio/_components/CodevalancheStudioSidebarListsView';
 import {useCodevalancheStudioTabContextMenu} from '@/app/studio/_components/codevalancheStudioTabContextMenu';
 import {updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
 import {CODEVALANCHE_STUDIO_SIDEBAR_ORGANIZER_DEFAULT_STATE as organizerState} from '@/app/studio/_components/codevalancheStudioSidebarOrganizerModel';
 import {openCodevalancheStudioBoardProject} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore';
 const stamp='2026-11-08T00:00:00Z';const workspace={id:'a',name:'Alpha',tenantId:'tenant',ownerId:'owner',rootDir:'C:/fixture/a',createdAt:stamp,updatedAt:stamp};
 const tasks={id:'tasks',name:'Tasks',tenantId:'tenant',ownerId:'owner',rootDir:'C:/fixture/tasks',reservedRole:'tasks_home',createdAt:stamp,updatedAt:stamp};
 const conversation={id:'ct',workspaceId:'tasks',title:'Sample task',createdAt:stamp,updatedAt:stamp,archived:false,pinned:false,deletedAt:null,lastActivityId:null,lastRunId:null,readAt:null};
 updateCodevalancheStudioProjectTabs(()=>({tabs:[{workspaceId:'a',name:'Alpha',conversationId:'ca'},{workspaceId:'tasks',name:'Sample task',conversationId:'ct',kind:'task'}],closed:[],home:null}));openCodevalancheStudioBoardProject('a');window.__removeTask=()=>updateCodevalancheStudioProjectTabs(state=>({...state,tabs:state.tabs.filter(tab=>tab.conversationId!=='ct')}));
 window.__calls=[];window.__mounts=0;window.__unmounts=0;window.fetch=async(url,opts)=>new Response(JSON.stringify(String(url).includes('/conversations')?{ok:true,conversations:[conversation]}:{ok:true,state:{}}),{status:200,headers:{'content-type':'application/json'}});
 const noop=()=>{};const workspaces=[workspace,tasks];
 function Sidebar({request}){const[archived,setArchived]=useState(window.__startArchived===true);window.__archived=archived;const [ready,setReady]=useState(true),[writable,setWritable]=useState(true);window.__setTabReady=setReady;window.__setTabWritable=setWritable;useEffect(()=>{window.__mounts++;return()=>window.__unmounts++},[]);return <div data-testid='sidebar'><CodevalancheStudioSidebarListsView
   tabContextRequest={request} tabContextReady={ready} tabContextWritable={writable} newBarEnabled homeBoard='conversations' isArchivedOpen={archived} onToggleArchived={()=>{window.__toggles=(window.__toggles||0)+1;setArchived(a=>!a)}} workspaces={workspaces} selectedWorkspace={workspace} selectedConversationId='ca' settledConversationId='ca' isConversationSelected={()=>false}
   organizerState={organizerState} organizerConversationsStatus='ready' organizerTimelineEntries={[]} organizerArchivedEntries={[]} pinnedConversationEntries={[]} tasksHomeConversations={[]} taskEntryByConversationId={new Map()} taskWorkspaceIds={new Set(['tasks'])}
   conversationTransientStates={{}} liveRunKeys={new Set()} projectWorkspaces={[workspace]} orderedWorkspaces={[workspace]} visibleWorkspaces={[workspace]} pinnedProjectIds={{}} expandedConversationProjectIds={{}} tasksSectionToggleKey='tasks'
   manualOrder={{pointerScopeProps:{onPointerMove:noop,onPointerCancel:noop}}} holdSidebarOrder={noop} releaseSidebarOrder={noop} conversationsForWorkspace={()=>[]} onOpenCoordinator={noop} resolveConversationRowTabIndex={()=>0}
   handleToggleProjectPin={id=>window.__calls.push(['pin',id])} openProjectRename={w=>window.__calls.push(['rename',w.id])} handleOpenProjectInExplorer={async w=>window.__calls.push(['explorer',w.id])}
   handleMarkProjectChatsRead={async id=>window.__calls.push(['read',id])} onTabContextToggleClosed={(w,c)=>window.__calls.push(['done',w,c])} setProjectPendingArchive={w=>window.__calls.push(['archive',w.id])} setProjectPendingRemoval={w=>window.__calls.push(['delete',w.id])} updateOrganizerState={noop}/></div>}
 function App(){return <Sidebar request={null}/>};
 const slot=document.createElement('div');slot.id='codevalanche-studio-board-slot';document.body.appendChild(slot);const root=createRoot(document.getElementById('root'));let n=0;window.__mount=()=>root.render(<App key={++n}/>);window.__ready=true;`,
 stubsBySpec:{'lucide-react':CODEVALANCHE_ICON_STUB,'next/navigation':`exports.useRouter=()=>({push:href=>window.__calls.push(['route',href]),refresh(){}});`,'next/link':`const R=require('react');module.exports=p=>R.createElement('a',{...p,prefetch:undefined},p.children);`},
 stubsByModule:{'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,'lib/localization/codevalancheLocalizationRuntime':`const{createCodevalancheTranslator}=require('@/lib/localization/codevalancheLocaleMessages');const snapshot={translator:createCodevalancheTranslator('en'),systemLocales:['en']};exports.useCodevalancheTextDirection=()=>"ltr";exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.getCodevalancheLocalizationServerSnapshot=()=>snapshot;exports.useCodevalancheLocalization=()=>snapshot;exports.subscribeCodevalancheLocalization=()=>()=>{};`,
 'app/studio/_components/CodevalancheAppIconBadge':'exports.useCodevalancheUnreadConversationItems=()=>[];',
 'app/studio/_components/useCodevalancheRunningWork':'exports.CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS=10000;exports.useCodevalancheRunningWork=()=>({items:[]});',
 'app/studio/_components/CodevalancheWindowControls':'exports.useCodevalancheWindowControlsModel=()=>null;',
 'app/studio/_components/CodevalancheStudioProjectIcon':'exports.CodevalancheStudioProjectIcon=()=>null;exports.useCodevalancheStudioProjectIcon=()=>null;exports.CodevalancheStudioProjectIconMark=()=>null;',
 'app/studio/_components/CodevalancheStudioProjectTabCard':'exports.CodevalancheStudioProjectTabCard=()=>null;',
 'app/studio/_components/CodevalancheStudioIndividualTasksSidebar':'exports.CodevalancheStudioIndividualTasksSidebar=()=>null;',
 'app/studio/_components/useCodevalancheStudioProjectsSettings':`exports.useCodevalancheStudioProjectsSettings=()=>({view:null,open:false,setOpen(){},authorizationFailed:false,pending:false,reset:{asking:false,cancel(){},confirm:async()=>{}}});`,
 'app/studio/_components/useCodevalancheConversationImportSync':`exports.useCodevalancheConversationImportSync=()=>({provenance:null,load(){},sync(){}});`,
 'app/studio/_components/CodevalancheStudioProjectSettingsBody':'exports.CodevalancheStudioProjectSettingsBody=()=>null;'}})
 const {page,errors}=await openCodevalancheChromiumBundle(t,bundle,{viewport:{width:1000,height:700},initialCss:await motionRegressionCss()})
 const { readCodevalancheStudioHomeBoards } = { readCodevalancheStudioHomeBoards: () => page.evaluate(() => JSON.parse(sessionStorage.getItem('codevalanche-studio:home-boards:v1') ?? 'null')) }
 for (const startArchived of [false, true]) {
  await page.evaluate(s => { (window as any).__startArchived = s; (window as any).__toggles = 0; (window as any).__mount() }, startArchived)
  const button = page.getByTestId('board-archived').first(); await button.waitFor({ timeout: 10000 })
  await button.evaluate((node: HTMLElement) => node.click())
  await page.waitForFunction(() => (window as any).__archived === true)
  assert.equal(await page.evaluate(() => (window as any).__toggles), startArchived ? 0 : 1, 'an archive already open is not toggled shut')
  const boards = await readCodevalancheStudioHomeBoards()
  assert.equal(boards?.board ?? null, null, 'the board closes')
  assert.equal(boards?.projectId ?? null, null, 'the focused project is left, so the archive is what the sidebar shows')
 }
 assert.deepEqual(errors, [])
})

test('an open archive is what the sidebar shows over a selected task (the task focus waits)', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync('app/studio/_components/CodevalancheStudioConversationSidebar.tsx', 'utf8')
  const line = source.split(/\r?\n/).find(text => /const focusedTasks = /.test(text)) ?? ''
  assert.match(line, /!isArchivedOpen/)
})
