/** Manual diagnostic: real sidebar list/row/menu React modules, synthetic data.
 * Invoke explicitly; timing values are observations, never flaky pass thresholds.
 * A03_SIDEBAR_PROFILE_OUTPUT optionally saves the complete measurement JSON.
 * A03_SIDEBAR_PROFILE_EXPECT=all reproduces the pre-R04 expectation (every row of an expanded list is mounted: 500 / 5,000
 * rows, the measurement that justified the windowing); the default is the shipped contract (every row stays in the list,
 * only the rows near the viewport and the open conversation are mounted).
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import {
 buildCodevalancheChromiumBundle,openCodevalancheChromiumBundle,
 CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("profile actual sidebar lists on comparable synthetic 500/5000 conversations",async t=>{
 const script=await buildCodevalancheChromiumBundle({
  entry:`
  import React from "react";import {createRoot} from "react-dom/client";import {flushSync} from "react-dom";
  import {CodevalancheStudioSidebarListsView} from "@/app/studio/_components/CodevalancheStudioSidebarListsView";
  import {createCodevalancheSidebarRowRegistry} from "@/app/studio/_components/codevalancheStudioSidebarLogicalRows";
  const noop=()=>{};const root=createRoot(document.getElementById("root"));
  const workspace={id:"fixture-project",name:"Synthetic project",rootDir:"C:/synthetic/sidebar",createdAt:"2026-01-01T00:00:00.000Z",updatedAt:"2026-01-01T00:00:00.000Z"};
  const pointer={onPointerMove:noop,onPointerCancel:noop};
  const manualOrder={drag:null,dropTarget:null,pointerScopeProps:pointer,projectPointerProps:()=>({}),conversationPointerProps:()=>({}),pinnedPointerProps:()=>({}),projectKeyDown:noop,conversationKeyDown:noop,pinnedKeyDown:noop};
  const organizerState={version:1,segment:"project",projectView:"by-project",sortKey:"created",groups:[],collapsedGroupIds:[],projectsSectionCollapsed:false,tasksSectionCollapsed:true,tasksHomeWorkspaceId:null};
  const subject={tenantId:"synthetic-tenant",userId:"synthetic-user"};
  let rows=[],expanded=false;const rowRegistry=createCodevalancheSidebarRowRegistry();
  function App(){
   return <CodevalancheStudioSidebarListsView
    composerDraftStorageSubject={subject} conversationTransientStates={{}} liveRunKeys={new Set()}
    selectedConversationId={rows.at(-1)?.id||""} settledConversationId={rows.at(-1)?.id||""} selectedWorkspace={workspace}
    organizerState={organizerState} organizerConversationsStatus="ready" organizerConversationsError={null}
    organizerTimelineEntries={[]} organizerArchivedEntries={[]} pinnedConversationEntries={[]}
    organizerGroupedLists={{groups:[],ungrouped:[]}} organizerListsLoading={false}
    tasksConversationList={{visible:[],hiddenCount:0,showToggle:false}} tasksHomeConversations={[]} taskEntryByConversationId={new Map()}
    tasksSectionToggleKey="tasks" projectWorkspaces={[workspace]} orderedWorkspaces={[workspace]} visibleWorkspaces={[workspace]}
    hiddenWorkspaceCount={0} allProjectsVisible={false} setAllProjectsVisible={noop}
    expandedConversationProjectIds={expanded?{[workspace.id]:true}:{}} pinnedProjectIds={{}}
    projectActionError={null} projectContextMenuWorkspaceId={null} setProjectContextMenuWorkspaceId={noop}
    editingGroupId={null} setEditingGroupId={noop} isArchivedOpen={false} archivedPendingActionKey={null}
    isCreating={false} isCreatingIndividualTask={false} isProjectExpanded={()=>true} conversationsForWorkspace={()=>rows}
    retryFailedOrganizerRead={null} holdSidebarOrder={noop} releaseSidebarOrder={noop}
    toggleConversationListExpanded={()=>{expanded=!expanded;flushSync(()=>root.render(<App/>))}}
    manualOrder={manualOrder} updateOrganizerState={noop} handleToggleProjectPin={noop} openProjectRename={noop}
    handleOpenProjectInExplorer={async()=>{}} handleMarkProjectChatsRead={async()=>{}} handleProjectClick={noop}
    handleCreateConversationLinkClick={noop} handleCreateConversationPointerDown={noop} handleCreateIndividualTask={async()=>{}}
    handleUnarchiveConversation={async()=>{}} handleAssignConversationToGroup={noop} handleCommitRenameGroup={noop}
    handleGroupColorChange={noop} handleDeleteGroup={noop} handleToggleGroupCollapsed={noop} handleUnassignConversation={noop}
    buildCrossProjectNavigationHandler={()=>noop} renderOrganizerConversationRow={()=>null} resolveOrganizerProjectLabel={()=>workspace.name}
    resolveConversationRowTabIndex={id=>id===rows.at(-1)?.id?0:-1} setOrganizerRefreshNonce={noop}
    setArchivedPendingDelete={noop} setProjectPendingRemoval={noop} setProjectPendingArchive={noop}
    onNavigateConversation={noop} onOpenConversation={()=>true}
    rowWindow={{registry:rowRegistry,keepMountedRowIds:rows.length?[rows.at(-1).id]:[]}}
   />;
  }
  const selector="[data-codevalanche-sidebar-row]";
  window.__profile={
   prepare(count){rows=Array.from({length:count},(_,i)=>({id:"synthetic-"+i,workspaceId:workspace.id,title:"Conversation "+i,pinned:false,archived:false,createdAt:"2026-01-01T00:00:00.000Z",updatedAt:"2026-01-01T00:00:00.000Z",readAt:"2026-01-01T00:00:00.000Z",lastRunId:null,lastActivityId:null,modelId:"",forkedFromConversationId:null}));expanded=false;},
   render(state){expanded=state;const start=performance.now();flushSync(()=>root.render(<App/>));const reactCommitMs=performance.now()-start;const layoutStart=performance.now();document.getElementById("root").getBoundingClientRect();return {reactCommitMs,forcedLayoutMs:performance.now()-layoutStart,rows:document.querySelectorAll(selector).length,totalRows:Number(document.querySelector('[data-sidebar-row-window]')?.getAttribute('data-total-rows')??document.querySelectorAll(selector).length),windowed:document.querySelector('[data-sidebar-row-window]')?.getAttribute('data-windowed')==='true',nodes:document.querySelectorAll("*").length,activeTailPresent:!!document.querySelector('[data-codevalanche-sidebar-row="'+rows.at(-1)?.id+'"]'),rowLinkTabStops:document.querySelectorAll(selector+'[tabindex="0"]').length};},
   async scrollToEnd(){const scroller=document.querySelector("[data-sidebar-reorder-scope]");const start=performance.now();scroller.scrollTop=scroller.scrollHeight;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const settleMs=performance.now()-start;const last=rows.at(-1)?.id;return {settleMs,rows:document.querySelectorAll(selector).length,nodes:document.querySelectorAll("*").length,lastRowMounted:!!document.querySelector('[data-codevalanche-sidebar-row="'+last+'"]'),firstRowMounted:!!document.querySelector('[data-codevalanche-sidebar-row="synthetic-0"]'),scrollHeight:scroller.scrollHeight,rowLinkTabStops:document.querySelectorAll(selector+'[tabindex="0"]').length};},
   clear(){flushSync(()=>root.render(null));},
  };
  window.__ready=true;
  `,
  stubsBySpec:{
   "next/link":'const React=require("react");module.exports=React.forwardRef(({prefetch,children,...props},ref)=>React.createElement("a",{...props,ref},children));',
   "next/navigation":'exports.useRouter=()=>({push(){},refresh(){},replace(){},prefetch(){}});',
   "lucide-react":CODEVALANCHE_ICON_STUB,
  },
  stubsByModule:{
   "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
   "lib/localization/codevalancheLocalizationRuntime":'exports.useCodevalancheTextDirection=()=>"ltr";',
   "app/studio/_components/CodevalancheGuestAdoptionDialog":'exports.CodevalancheGuestAdoptionSidebarRow=()=>null;',
  },
 });
 const {page,errors}=await openCodevalancheChromiumBundle(t,script,{viewport:{width:1000,height:700}})
 await page.addStyleTag({content:await motionRegressionCss()})
 await page.addStyleTag({content:"#root{width:300px;height:700px;display:flex;flex-direction:column}"})
 const cdp=await page.context().newCDPSession(page)
 await cdp.send("Performance.enable")
 const metrics=async()=>Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.filter(x=>["Nodes","JSEventListeners","JSHeapUsedSize","JSHeapTotalSize"].includes(x.name)).map(x=>[x.name,x.value]))
 await cdp.send("HeapProfiler.collectGarbage")
 const initial=await metrics(),samples:any[]=[]
 // Warm dependencies with a small list, then identical operation order and three samples per size.
 await page.evaluate(()=>{(window as any).__profile.prepare(10);(window as any).__profile.render(false);(window as any).__profile.clear()})
 for(const count of [500,5000])for(let repeat=0;repeat<3;repeat++){
  await page.evaluate(n=>(window as any).__profile.prepare(n),count)
  const collapsed=await page.evaluate(()=>(window as any).__profile.render(false))
  assert.equal(collapsed.rows,6);assert.equal(collapsed.activeTailPresent,true);assert.equal(collapsed.rowLinkTabStops,1)
  const expanded=await page.evaluate(()=>(window as any).__profile.render(true))
  assert.equal(expanded.rowLinkTabStops,1)
  if(process.env.A03_SIDEBAR_PROFILE_EXPECT==="all")assert.equal(expanded.rows,count)
  else{
   assert.equal(expanded.totalRows,count,"every conversation is still in the list")
   assert.equal(expanded.windowed,true)
   assert.ok(expanded.rows<=80&&expanded.rows>=20,"expanded rows follow the viewport, not the list: "+expanded.rows+" of "+count)
   assert.equal(expanded.activeTailPresent,true,"the open conversation stays mounted wherever it is")
  }
  const expandedMemory=await metrics()
  const scrolledToEnd=process.env.A03_SIDEBAR_PROFILE_EXPECT==="all"?null:await page.evaluate(()=>(window as any).__profile.scrollToEnd())
  if(scrolledToEnd){assert.equal(scrolledToEnd.lastRowMounted,true);assert.equal(scrolledToEnd.firstRowMounted,false);assert.ok(scrolledToEnd.rows<=80,"rows at the end: "+scrolledToEnd.rows)}
  await cdp.send("HeapProfiler.collectGarbage")
  const expandedAfterGc=await metrics()
  const collapsedAgain=await page.evaluate(()=>(window as any).__profile.render(false))
  assert.equal(collapsedAgain.rows,6)
  await page.evaluate(()=>(window as any).__profile.clear())
  await cdp.send("HeapProfiler.collectGarbage")
  samples.push({count,repeat,collapsed,expanded,scrolledToEnd,expandedMemory,expandedAfterGc,collapsedAgain,afterClear:await metrics()})
 }
 assert.deepEqual(errors,[])
 const result={fixture:"actual SidebarListsView + ConversationRow + Radix menus; synthetic data",browser:page.context().browser()?.version(),initial,samples,
  exclusions:["Product app/globals.css compiled through the existing Tailwind/PostCSS helper; 300x700px container; no full Shell.","Icons replaced by svg stub; router is inert; guest adoption excluded; no account/network/OS operations.","Manual order callbacks supplied inert: this profile does not qualify drag/keyboard behavior.","Memory is Chromium CDP JS heap/nodes/listeners, not renderer-process-tree peak or retained private project data."],
  expectation:process.env.A03_SIDEBAR_PROFILE_EXPECT==="all"?"all rows mounted (pre-R04)":"windowed (R04)",decision:"Timing values are observations; no timing threshold is asserted."}
 if(process.env.A03_SIDEBAR_PROFILE_OUTPUT)fs.writeFileSync(process.env.A03_SIDEBAR_PROFILE_OUTPUT,JSON.stringify(result,null,2)+"\n")
 console.log(JSON.stringify(result))
})
