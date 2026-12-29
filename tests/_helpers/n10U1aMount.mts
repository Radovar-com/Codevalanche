// n10 U1a: the owner's merge and notice cards, mounted in real Chromium with the app's
// compiled stylesheet, in Romanian. Two places show them: DECISIONS in the project's
// left bar (`CodevalancheStudioSidebarDecisions`) and the line above the agent's
// composer (`CodevalancheStudioAgentBands`). The desktop server is stood in for by
// `window.fetch`: every POST is recorded, nothing is asked of a model.
// `sourceRevision` mounts the components as they were at a commit ("Acum").
import type { TestContext } from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "./codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "./codevalancheMotionRegression.mts"

const bundles = new Map<string, Promise<string>>()

export const u1aTask = (id: string, title: string, merge: object | null, ownerNeed: string | null, extra: object = {}) => ({
  assignmentId: id, assignmentRevision: 3, taskRevision: 5, threadId: id, conversationId: `chat-${id}`, title, state: "verified",
  criterion: "", summary: null, roundCount: null, automaticReopenCount: null, changedFiles: [], checks: [], unread: false, activeAssignment: true, stale: false,
  owner: { threadId: "thread_coordinator", conversationId: "coord" }, reopenedBy: null, acceptedBy: null, stoppedBy: null, reopenNote: null, pendingHumanDecision: null,
  modelId: null, modelLabel: null, providerId: null, effort: null, fastMode: null, options: [], attentionItems: [], nativeError: null, nativeWorking: false,
  updatedAt: "2026-11-14T15:00:00.000Z", worktreePath: null, check: { outcome: "passed", note: null, tests: null, round: 1 },
  ...(merge ? { merge } : {}), ownerStatus: { group: ownerNeed ? "needs_owner" : "can_close", ownerNeed }, ...extra,
})

export async function mountU1a(t: TestContext, input: { tasks: object[]; overview?: object; approvals?: object; waiting?: object[]; showChatApprovals?: boolean; elsewhere?: { workspaceId: string; name: string; count: number }[]; theme?: "light" | "dark"; sourceRevision?: string; stubs?: Record<string, string>; width?: number; height?: number; timezoneId?: string; panel?: boolean }) {
  const key = (input.sourceRevision ?? "worktree") + (input.stubs ? JSON.stringify(input.stubs) : "")
  if (!bundles.has(key)) bundles.set(key, buildCodevalancheChromiumBundle({
    sourceRevision: input.sourceRevision,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
      "app/studio/_components/useCodevalancheAgentLimitReset": "exports.useCodevalancheAgentLimitReset=()=>null;",
      "app/studio/_components/useCodevalancheRunningWork": "exports.refreshCodevalancheRunningWork=async()=>{};exports.useCodevalancheRunningWork=()=>({items:[]});",
      ...input.stubs,
    },
    entry: `
    window.__posts=[];window.__refreshes=0;window.__fail=null;
    // The test page is not a secure context: the app's request ids need this there only.
    if(!crypto.randomUUID)crypto.randomUUID=()=>'00000000-0000-4000-8000-'+Math.random().toString(16).slice(2,14).padEnd(12,'0');
    window.fetch=async(url,init)=>{const body=init&&init.body?JSON.parse(init.body):null;if(init&&init.method==='POST')window.__posts.push({url:String(url),body});
      if(window.__fail&&init&&init.method==='POST'){const f=window.__fail;window.__fail=null;return new Response(JSON.stringify(f.body),{status:f.status,headers:{'content-type':'application/json'}})}
      if(init?.method==='POST' && String(url).endsWith('/retry')){
        const row=window.__ownerCards?.find(card=>String(url).endsWith('/projects/owner-cards/'+card.id+'/retry'));
        if(row)return Response.json({ok:true,card:{id:Number(row.id),kind:row.kind,eventCount:row.eventCount,createdAtMs:Date.parse(row.createdAt)}});
      }
      if(init?.method==='POST' && body?.action==='task' && !body.taskAction?.startsWith('merge_')){
        if(body.taskAction==='repeat_check')return Response.json({ok:true,started:true});
        const row=window.__commandTasks?.find(t=>t.assignmentId===body.assignmentId);
        if(!row)return Response.json({ok:false,error:'projects_task_not_found'},{status:409});
        const lead='thread_coordinator';
        return Response.json({ok:true,state:{revision:7,controllerTerm:0,operations:{},assignments:{},attentionItems:{},targetSnapshots:{},
          project:{mode:'coordinator',lifecycle:'active',coordinatorThreadId:lead,workspaceIds:['w1']},threads:{
            [lead]:{role:'coordinator',threadId:lead,conversationId:'coord',status:'idle',title:'Coordinator'},
            [row.assignmentId]:{role:'worker',threadId:row.assignmentId,conversationId:row.conversationId,parentThreadId:lead,status:'resolved',title:row.title}}}});
      }
      if(String(url).endsWith('/projects/approvals'))return new Response(JSON.stringify({ok:true,openActions:[]}),{status:200,headers:{'content-type':'application/json'}});
      if(window.__view&&String(url).includes('view=overview'))return new Response(JSON.stringify({ok:true,view:window.__view}),{status:200,headers:{'content-type':'application/json'}});
      return new Response(JSON.stringify({ok:true,state:{}}),{status:200,headers:{'content-type':'application/json'}})};
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioCoordinatorContext} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import {CodevalancheStudioCoordinatorEventRow} from '@/app/studio/_components/CodevalancheStudioCoordinatorEventRow';
    import {readCodevalancheMissionsEvent} from '@/app/studio/_components/codevalancheStudioPeerMessagePresentation';
    import {CodevalancheStudioAgentBands} from '@/app/studio/_components/CodevalancheStudioAgentBands';
    import {ApprovalRow} from '@/app/studio/_components/CodevalancheResponseTimelineRunRows';
    import {buildApprovalPart} from '@/app/studio/_components/codevalancheResponseTimelineModel';
    import {CodevalancheStudioSidebarDecisions} from '@/app/studio/_components/CodevalancheStudioSidebarDecisions';
    import {CodevalancheStudioDecisionsPopover} from '@/app/studio/_components/CodevalancheStudioDecisionsPopover';
    import {followCodevalancheStudioRequestAnchor} from '@/app/studio/_components/codevalancheStudioRequestAnchor';
    import {buildCodevalancheStudioDecisions} from '@/app/studio/_components/codevalancheStudioDecisionsModel';
    // The conversation header's "Waiting on you" button and its panel, opened as the owner opens it.
    function Panel({children}){const[anchor,setAnchor]=useState(null);const[open,setOpen]=useState(false);
      return <header style={{display:'flex',justifyContent:'flex-end',padding:8}}><div ref={setAnchor}/>{anchor&&<CodevalancheStudioDecisionsPopover anchor={anchor} count={window.__tasks.length} open={open} onOpenChange={setOpen}>{children}</CodevalancheStudioDecisionsPopover>}</header>}
    function App(){
      const[tasks,setTasks]=useState(window.__tasks);const[extra,setExtra]=useState(window.__overview||{});const[approvals,setApprovals]=useState(window.__approvals||null);
      window.__ownerCards=approvals?.ownerCards;
      window.__commandTasks=tasks;
      window.__setTasks=setTasks;window.__setOverview=setExtra;window.__setApprovals=setApprovals;
      const overview={coordinatorConversationId:'coord',lifecycle:'active',finishedAt:null,localAccess:true,threads:[],tasks,...extra};
      const view={...buildCodevalancheStudioDecisions({workspaceId:'w1',conversations:tasks.map(t=>({id:t.conversationId,title:t.title})),running:[],projections:new Map(),tasks,overview}),...(approvals?{ownerApprovals:approvals}:{})};if(window.__waiting)view.waiting=[...window.__waiting,...view.waiting];
      const surface={workspaceId:'w1',workspaceName:'magazin',conversationId:'coord',workspaceRootDir:'C:/magazin',summary:null,overview,discovery:null,
        refresh(){window.__refreshes++},openThread(){},modelPickerRequest:null,requestModelPicker(){},modelPickerOpened(){},onSettings(tab){(window.__settings=window.__settings||[]).push(tab)},onOpenFile(){}};
      const decisions=<CodevalancheStudioSidebarDecisions workspaceId="w1" view={view}
          hrefOf={(c,ref)=>'#'+(ref?'projects-native-request-'+encodeURIComponent(ref):c)} onOpenConversation={(e,c,ref)=>{
            e.preventDefault();window.__opened=c;if(ref)followCodevalancheStudioRequestAnchor({workspaceId:'w1',conversationId:c,requestEventRef:ref});
          }} expandGroup={()=>{}} refreshOverview={()=>{window.__refreshes++}} elsewhere={window.__elsewhere} onOpenProject={()=>{}} coordinatorConversationId="coord"/>;
      if(window.__panel)return <CodevalancheStudioCoordinatorContext.Provider value={surface}><Panel>{decisions}</Panel></CodevalancheStudioCoordinatorContext.Provider>;
      return <CodevalancheStudioCoordinatorContext.Provider value={surface}><div style={{display:'flex',gap:16,padding:16,alignItems:'flex-start'}}>
        <aside data-testid="u1a-side" data-cv-frame-zone="side" style={{width:320,flex:'none'}} className="cv-sb">{decisions}</aside>
        <main data-testid="u1a-agents" style={{flex:1,display:'flex',flexDirection:'column',gap:12,minWidth:0}}>
          {extra.teamRows?.map((row, i) => <CodevalancheStudioCoordinatorEventRow key={i} event={readCodevalancheMissionsEvent('agent-coordination:missions:'+i, row)} />)}
          {tasks.map(t=><section key={t.assignmentId} data-testid={'agent-'+t.assignmentId}><div data-codevalanche-chat-workspace="w1" data-codevalanche-chat-conversation={t.conversationId}>
            <CodevalancheStudioAgentBands conversationId={t.conversationId}/></div></section>)}
          {window.__showChatApprovals && window.__waiting?.filter(card=>card.kind==='approval').map(card=><section key={card.key} data-testid={'approval-'+card.key}>
            <ApprovalRow part={buildApprovalPart(card.approval,null)} pendingAction={null} onRunAction={(_,run)=>void run()}
              onApproveOnce={()=>{window.__chatAnswer=[card.key,'allow']}} onAlwaysAllow={()=>{window.__chatAnswer=[card.key,'always']}}
              onDeny={reason=>{window.__chatAnswer=[card.key,'deny',reason]}}/>
          </section>)}
        </main>
      </div></CodevalancheStudioCoordinatorContext.Provider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }))
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await (await browser.newContext({ viewport: { width: input.width ?? 1180, height: input.height ?? 900 }, deviceScaleFactor: process.env.U1A_SHOTS ? 2 : 1, ...(input.timezoneId ? { timezoneId: input.timezoneId } : {}) })).newPage()
  await page.addInitScript(value => { (window as any).__tasks = value.tasks; (window as any).__overview = value.overview; (window as any).__approvals = value.approvals; (window as any).__waiting = value.waiting }, { tasks: input.tasks, overview: input.overview ?? {}, approvals: input.approvals ?? null, waiting: input.waiting ?? null })
  await page.addInitScript(value => { (window as any).__elsewhere = value }, input.elsewhere ?? [])
  if (input.panel) await page.addInitScript(() => { (window as any).__panel = true })
  if (input.showChatApprovals) await page.addInitScript(() => { (window as any).__showChatApprovals = true })
  return openCodevalancheChromiumBundle(t, await bundles.get(key)!, { page, initialCss: await motionRegressionCss(), theme: input.theme ?? "light", language: "ro" })
}
