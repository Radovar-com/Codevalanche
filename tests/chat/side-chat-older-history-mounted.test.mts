import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * A side chat is a copy of its conversation, and the report route answers with the newest 80
 * entries plus `entryTotal`/`entriesTruncated` (projection/reports.rs, `ReportOptions::default`).
 * The pane showed those 80 as the whole chat. The real hook, panel and history region run here;
 * only the network answers and the composer are stand-ins.
 */
const script = () => buildCodevalancheChromiumBundle({ stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
  "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation=()=>{};",
  "app/studio/_components/containers/AgentChatContainer": `const R=require('react');
    const{CodevalancheStudioTranscriptCollapsedHistory:History}=require('@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory.tsx');
    exports.AgentChatContainer=p=>R.createElement('section',null,
      R.createElement(History,{turns:[],onShowEarlier(){},onShowAll(){},historyIncomplete:p.historyIncomplete,historyLoading:p.historyLoading,historyOlderRemaining:p.historyOlderRemaining,onRetryHistory:p.onRetryHistory}),
      R.createElement('button',{'data-testid':'climb',onClick:()=>p.onRequestOlderHistory?.()},'climb'),
      R.createElement('button',{'data-testid':'refresh',onClick:()=>p.onProjectsActionChanged()},'refresh'),
      R.createElement('output',{'data-testid':'shown'},p.conversation.entries.length+':'+p.conversation.entries[0].id+':'+p.conversation.entries.at(-1).id));`,
}, entry: `import React from'react';import{createRoot}from'react-dom/client';
  import{useCodevalancheStudioSideChat}from'@/app/studio/_components/containers/useCodevalancheStudioSideChat';
  import{CodevalancheStudioSideChatPanel}from'@/app/studio/_components/CodevalancheStudioSideChatPanel';
  import{writeCodevalancheStudioSideChatTabs,addCodevalancheStudioSideChatTab,CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as EMPTY}from'@/app/studio/_components/codevalancheStudioSideChatTabs';
  const entries=Array.from({length:205},(_,i)=>({id:'e'+i,kind:i%2?'agent':'user',title:'t',body:'message '+i,createdAt:new Date(1.76e12+i*1000).toISOString(),changedPaths:[],status:'ready'}));
  window.__requests=[];window.__failPages=0;
  const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
  const base={workspaceId:'w1',workspaceName:'W',entryTotal:205};
  window.fetch=async input=>{const url=new URL(String(input),'http://studio.test');window.__requests.push(url.pathname+url.search);
    if(url.pathname.endsWith('/report'))return json({ok:true,report:{...base,entries:entries.slice(-80),entryLimit:80,entriesTruncated:true},agentLoopHistory:[]});
    if(window.__failPages>0){window.__failPages--;return json({ok:false,error:'busy'},500)}
    const id=url.searchParams.get('beforeEntryId')??url.searchParams.get('beforeId');const end=id?entries.findIndex(e=>e.id===id):205-Number(url.searchParams.get('before')??0);
    const limit=Number(url.searchParams.get('limit')??80),start=Math.max(0,end-limit);
    return json({ok:true,revision:'r1',slice:{selectedConversationId:'side-a',selectedConversationArchived:false,startProvenance:null,conversationReport:{...base,entries:entries.slice(start,end)},agentLoopHistory:[]},page:{total:205,revisionChanged:false}})};
  writeCodevalancheStudioSideChatTabs('w1',addCodevalancheStudioSideChatTab(EMPTY,'c1','side-a'),window.localStorage);
  function App(){const[active,setActive]=React.useState('side-a');
    const controller=useCodevalancheStudioSideChat({workspaceId:'w1',isActive:true,activeTabId:active,onActiveTabChange:setActive,conversationId:'c1',conversations:[{id:'c1'}]});
    return <CodevalancheStudioSideChatPanel composerDraftStorageSubject={{tenantId:'t',userId:'u'}} controller={controller} workspaces={[]} selectedWorkspace={{id:'w1'}} previewSession={null} workspaceModelPreference={null} intakeReport={null} latestWorkspaceSnapshotId={null} setError={()=>{}} conversations={[]}/>}
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` })

test("a side chat longer than one page reads its older messages when the person climbs, and keeps them after a refresh", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const shown = page.getByTestId("shown")
  await shown.filter({ hasText: "80:e125:e204" }).waitFor()
  assert.equal(await page.getByTestId("studio-transcript-history-loading").count(), 1, "the older messages have their place above")
  await page.getByTestId("climb").click()
  await shown.filter({ hasNotText: "80:e125" }).waitFor({ timeout: 5_000 })
  const afterClimb = (await shown.textContent())!
  assert.match(afterClimb, /:e204$/u)
  assert.ok(Number(afterClimb.split(":")[0]) > 80)
  const reads = await page.evaluate(() => (window as any).__requests.length)
  await page.getByTestId("refresh").click()
  await page.waitForFunction(count => (window as any).__requests.length > count, reads)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await shown.textContent(), afterClimb, "a refresh does not take the older messages away again")
  assert.deepEqual(errors, [])
})

test("a page that could not be read says how many messages are missing and offers Retry", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await script())
  await page.getByTestId("shown").filter({ hasText: "80:e125:e204" }).waitFor()
  await page.evaluate(() => { (window as any).__failPages = 1 })
  await page.getByTestId("climb").click()
  const missing = page.getByTestId("studio-transcript-history-incomplete")
  await missing.waitFor({ timeout: 5_000 })
  assert.match((await missing.textContent())!, /125/u)
  await page.getByTestId("studio-transcript-history-retry").click()
  await page.getByTestId("shown").filter({ hasNotText: "80:e125" }).waitFor({ timeout: 5_000 })
})
