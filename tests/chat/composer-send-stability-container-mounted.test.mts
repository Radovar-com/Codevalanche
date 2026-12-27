import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium, type Browser } from "@playwright/test"
import { exerciseQueueRecovery } from "../_helpers/agentMessageQueueRecovery.mts"
import { exerciseMessageWindowTransition, windowContractEntry, windowContractStubs } from "../_helpers/agentMessageWindowTransition.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { sol02Receipt } from "../_helpers/sol02SteerRendererHarness.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real worker panel mounts the real AgentChatContainer. Only visual leaves
// are probes; model restore, discovery, permissions, drafts and Send are real.
// Send jumped 23 px one run in two (Disciplina, 28 Nov 2026), in the fixture
// only: the probe's own <section> (no height) broke the panel's h-full chain,
// and the worker panel was not in a pane, so the chat took its content's height
// and a longer answer pushed Send down. In the app the panel sits in a
// fixed-height pane (CodevalanchePaneHost) and the transcript scrolls instead.
// Now the probe adds no box and the worker panel sits in such a pane.
const empty = "module.exports=new Proxy({__esModule:true},{get:(o,k)=>k in o?o[k]:()=>null});"
const panelProbe = `const R=require('react');const Real=require('@/app/studio/_components/CodevalancheStudioChatPanel.tsx').CodevalancheStudioChatPanel;exports.CodevalancheStudioChatPanel=p=>{
  window.__panels[p.conversationId]=p;R.useEffect(()=>{window.__mounts[p.conversationId]=(window.__mounts[p.conversationId]||0)+1},[]);
  const tracked = window.__fixtureConfig?.reenterDuringCreation && p.conversationId==='draft-new' ? {
    ...p, async onRunAgentLoop(...args) {
      const outcome=await p.onRunAgentLoop(...args);
      window.__draftSendOutcome=outcome;
      (window.__draftSendSettlements??=[]).push(outcome);
      return outcome;
    },
  } : p;
  return R.createElement('section',{'data-testid':'composer-'+p.conversationId,style:{display:'contents'}},R.createElement(Real,tracked))};`

async function fixtureScript(wire?: string, extra = "") {
  return buildCodevalancheChromiumBundle({ sourceRevision: process.env.CODEVALANCHE_SEND_STABILITY_BASELINE, stubsBySpec: {
    "next/navigation": `exports.useRouter=()=>({push(href){
      window.__routePushes.push(href);
      if(window.__fixtureConfig?.followCreatedConversation){
        const url=new URL(href,location.href);
        const conversationId=url.searchParams.get('conversationId');
        if(url.pathname==='/studio'&&url.searchParams.get('workspaceId')==='workspace-fixture'&&conversationId)
          window.__navigatePrimary(conversationId);
      }
    },refresh(){},replace(){}});exports.useSearchParams=()=>new URLSearchParams();exports.usePathname=()=>'/studio';`,
    "next/link": "const R=require('react');module.exports=p=>R.createElement('a',p,p.children);",
    "next/image": "const R=require('react');module.exports=p=>R.createElement('img',p);",
    "lucide-react": CODEVALANCHE_ICON_STUB,
    "@/app/studio/_components/CodevalancheStudioChatPanel": panelProbe,
  }, stubsByModule: {
    ...(wire ? windowContractStubs(wire) : {}),
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
    "app/studio/_components/CodevalancheStudioPromptTimeline": empty,
    "app/studio/_components/CodevalancheStudioComposerAnnotationChips": empty,
    "app/studio/_components/CodevalancheStudioComposerFigmaChip": empty,
    "app/studio/_components/CodevalancheAgentHandoff": empty,
    "app/studio/_components/CodevalancheStudioPaneChrome": "const R=require('react');exports.CodevalancheStudioPaneHeader=p=>R.createElement('header',null,p.children,p.controls);",
  }, entry: `
    import React from 'react';import{createRoot}from'react-dom/client';
    import{AgentChatContainer as RealAgentChatContainer}from'@/app/studio/_components/containers/AgentChatContainer';
    import{CodevalancheStudioShellChatBanners}from'@/app/studio/_components/CodevalancheStudioShellChatHeader';
    import{CodevalancheStudioProjectWorkerPanel}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import { SonnerToastHost } from '@/app/_components/SonnerToastHost';
    import{CodevalancheStudioCoordinatorContext}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{replayCodevalancheAgentRunState as replay}from'@/lib/agent/codevalancheAgentRunStateReducer';
    import{readStoredComposerRunDraftState,writeStoredAppModelPreference}from'@/app/studio/_components/containers/studioComposerDraftStorage';
    import{refreshCodevalancheSession}from'@/lib/codevalanche/session/codevalancheSessionStore';
    import{keepRecoveredSessionDraft}from'@/app/studio/_components/containers/studioRecoveredSessionDraft';
    import{publishAgentChatRunBoundary}from'@/app/studio/_components/containers/agentChatRunBoundarySignal';
    import{buildCodevalancheHarnessSteerDeliveredEnvelope,buildCodevalancheHarnessSteerPickedUpEnvelope}from'@/lib/agent/codevalancheAgentHarnessTelemetry';
    window.codevalancheDesktop={enabled:true,source:'local-sidecar',platform:'windows'};
    window.__panels={};window.__requests=[];window.__errors=[];window.__mounts={};window.__outcomes=[];window.__routePushes=[];
    if(window.__fixtureConfig?.recoveredSession)keepRecoveredSessionDraft(window.__fixtureConfig.recoveredSession);
    window.__readStoredDraft=id=>readStoredComposerRunDraftState(subject,workspace.id,id,'fixture-revision')?.draft??null;
    const config=window.__fixtureConfig??{},subject={tenantId:'tenant-fixture',userId:'owner-fixture'};
    const Drawn = ({id}) => { window.__drawn?.(id); return null };
    const SlowRow = React.memo(({id}) => { const start=performance.now(); while(performance.now()-start<3); return null });
    const AgentChatContainer = props => {
      const [visibleConversation, setVisibleConversation] = React.useState(config.permissionReceipt?'draft-new':props.conversationId);
      const [mountVersion, remount] = React.useReducer(value=>value+1,0);
      const [creationError, setCreationError] = React.useState(null);
      // The app's own navigation is drawn in steps: an answer can arrive between the drawing and the change on screen.
      window.__navigatePrimary = config.drawnNavigation ? id=>React.startTransition(()=>setVisibleConversation(id)) : setVisibleConversation;
      window.__remountPrimary = remount;
      window.__renderedOwner = props.composerDraftStorageSubject.userId;
      const created = config.followCreatedConversation && createdConversation?.receipt.id===visibleConversation
        ? createdConversation.receipt : null;
      const container = <RealAgentChatContainer key={mountVersion} {...props} conversationId={visibleConversation}
        setError={config.showCreationErrors ? error=>{props.setError(error);setCreationError(error)} : props.setError}
        conversation={visibleConversation==='draft-new'?null:created?{...props.conversation,...created}:props.conversation}/>;
      if(config.showCreationErrors) return <>{container}<div data-testid="creation-error-banner" style={{position:'fixed',top:0,left:0}}>
        <CodevalancheStudioShellChatBanners error={creationError} workspaceDurability={null} latestWorkspaceSnapshotId={null} isRestoringSnapshot={false} onRestoreLatestSnapshot={()=>{}}/>
      </div></>;
      if(config.drawnNavigation) return <>{container}<Drawn id={visibleConversation}/>{Array.from({length:40},(_,row)=><SlowRow key={row} id={visibleConversation}/>)}</>;
      // The desktop primary pane supplies a fixed vertical constraint. The
      // synthetic row otherwise bottom-aligns this child at its intrinsic height.
      return (config.queuedSteerDiscard || config.queueSettlementSnapshotRace) ? <div style={{display:'flex',flexDirection:'column',height:'100%',minHeight:0,minWidth:0,flex:1,overflow:'hidden'}}>
        {container}
      </div> : container;
    };
    const workspace={id:'workspace-fixture',tenantId:subject.tenantId,ownerId:subject.userId,name:'Fixture',rootDir:'C:/isolated/fixture',slug:'fixture',templateId:'general_code_project',createdAt:'2026-11-13T00:00:00Z',updatedAt:'2026-11-13T00:00:00Z',gitInitialized:false,latestCommitSha:null,projectContextId:null};
    const terra={connectionId:'codex-fixture',driverId:'codex',modelId:'gpt-6.1-terra',harnessId:'codex'};
    const sonnet={connectionId:'claude-fixture',driverId:'anthropic-cli',modelId:'claude-sonnet-5-5',harnessId:'claude-code'};
    const haiku={...sonnet,modelId:'claude-haiku-5-5'};
    const local={connectionId:'local-fixture',driverId:'creator-local',modelId:'lfm2.5:24b-a2b',harnessId:'codex'};
    const row=(id,label,choice)=>({id,label,provider:choice.driverId,providerId:choice.driverId,providerStatus:'ready',isDefault:id.startsWith('codex:'),modelChoice:choice,harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]});
    const allModels=[row('codex:gpt-6.1-terra','GPT 6.1 Terra',terra),row('claude:claude-sonnet-5-5','Claude Sonnet 5.5',sonnet),row('claude:claude-haiku-5-5','Claude Haiku 5.5',haiku),row('creator-local:lfm2.5:24b-a2b','LFM2.5',local)];
    let models=config.onlyTerra?allModels.slice(0,1):config.foreignAccount?allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m):allModels;
    let stage='old',taskRevision=1,heldReport=null;
    const entry=(id,role,body,runId)=>({id,kind:role==='assistant'?'agent':'user',title:role==='assistant'?'Assistant':'Owner',body,relatedId:runId,status:'success',changedPaths:[],changedFiles:[],changedFileDiffs:[],createdAt:'2026-11-13T02:00:00Z'});
    const steerMessageId='native-steer-a';
    let steerEntry=null;
    const oldEntries=[entry('old-user','user','Original task','run-old'),entry('old-answer','assistant','Original completed answer','run-old')];
    const report=(id,worker=false)=>{const choice=id==='worker-b'?haiku:sonnet;const entries=!worker?(id==='coordinator' && steerEntry ? [steerEntry] : (config.queuedSteerDiscard || config.queueSettlementSnapshotRace) && id==='coordinator' ? oldEntries : []):stage==='old'?oldEntries:[...oldEntries,entry('new-task','user','From Coordinator: inspect the second change','run-new'),...(stage==='finished'?[entry('new-answer','assistant','New external final answer','run-new')]:[])];return {workspaceId:workspace.id,workspaceName:'Fixture',entries,entryTotal:entries.length,promptPresets:[],generatedAt:'2026-11-13T02:00:'+String(taskRevision).padStart(2,'0')+'Z',modelId:worker?choice.driverId+':'+choice.modelId:'codex:gpt-6.1-terra',modelPreference:worker?{modelChoice:choice,reasoningEffort:null}:null,permissionMode:worker?'bypassPermissions':null,goals:[]}};
    const event=(seq,kind,payload)=>({v:1,runId:'run-new',seq,ts:'2026-11-13T02:00:01Z',kind,payloadV:1,payload});
    const journal=()=>{const tool={toolCallId:'external',capabilityId:'external_agent.run',providerId:'external-agent'};return [event(1,'run.started',{actor:{id:'owner',kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:C:/isolated/fixture',conversationId:'worker-a'},engine:{selectedModelId:'anthropic-cli:claude-sonnet-5-5',modelChoice:sonnet,source:'manual'},goal:null,permissionMode:'ask',permissionSnapshot:[],fullAccessAuthority:null,retryOfRunId:null,parentRunId:null,correlationId:'fixture'}),event(2,'tool.requested',{...tool,input:{prompt:'Inspect second change.'},cancelPolicy:'boundary_only'}),event(3,'tool.started',tool),event(4,'tool.stdout',{...tool,chunk:JSON.stringify({format:'codevalanche.assistant_delta.v1',itemId:'message',text:'Inspecting the new external change.',done:false})}),...(stage==='finished'?[event(5,'tool.resolved',{...tool,output:{assistantMessage:'New external final answer',worktreePath:'C:/isolated/fixture',exitCode:0,diffArtifact:{artifactId:'diff',format:'unified_diff',content:''}}}),event(6,'run.finished',{reason:'completed'})]:[])];};
    window.__heldReports=[];window.__heldModels=[];window.__releaseModels=()=>{for(const done of window.__heldModels.splice(0))done()};window.__setModels=mode=>{models=mode==='all'?allModels:mode==='terra'?allModels.slice(0,1):allModels.map(m=>m.modelChoice.driverId==='anthropic-cli'?{...m,modelChoice:{...m.modelChoice,connectionId:'foreign-account'}}:m);window.dispatchEvent(new Event('codevalanche-desktop-provider-runtime-changed'))};
    window.__releaseReports=()=>{for(const done of window.__heldReports.splice(0))done()};

    function boundSend(body, runId = 'run-bound-send') {
      const record = (seq, kind, payload) => ({
        ...event(seq, kind, payload), runId, ...(config.steerAuthority ? {ts:new Date().toISOString()} : {}),
      });
      const tool = {toolCallId:'edit', capabilityId:'external_agent.run', providerId:'external-agent'};
      const binding = {generation:'d3dd392b-c78d-4c01-b5ff-d72908b87209', operationId:'send-operation',
        journalLogId:'send-log', runId, tenantId:subject.tenantId, userId:subject.userId, workspaceId:body.workspace.id,
        conversationId:body.workspace.conversationId, origin:'studio', admissionRequestId:body.admissionKey, requestSha256:'a'.repeat(64)};
      const started = record(1,'run.started',{actor:{id:subject.userId,kind:'local_user'},workspace:body.workspace,
        engine:body.engine,permissionSnapshot:[],runtimeContractVersion:1,nativeRunBinding:binding});
      const envelope = {ok:true,runId,requestId:'bound-send',incidentId:body.incidentId};
      const receipt = {...envelope, state:replay([started]), stateSeq:1, decisionVersion:1, receipt:{received:true,
        runId,admissionKey:body.admissionKey,workspaceId:body.workspace.id,conversationId:body.workspace.conversationId}};
      const live = [started, record(2,'tool.requested',{...tool,cancelPolicy:'boundary_only',input:{prompt:body.acceptedPrompt}}),
        record(3,'tool.started',tool)];
      const decisions = {runId,stateSeq:live.length,decisions:{status:'running',cancelRequested:false,pendingApprovalIds:[],
        requestedApprovalToolIds:[],planId:null,runningExternalToolCallId:tool.toolCallId,activeTool:null,question:null}};
      const finished = [...live, record(4,'tool.exited',{...tool,exitCode:0}),record(5,'tool.resolved',{...tool,output:{
        assistantMessage:'Updated the sample.',worktreePath:workspace.rootDir,exitCode:0,diffArtifact:{artifactId:'sample-diff',
          format:'unified_diff',content:['diff --git a/sample.txt b/sample.txt','--- a/sample.txt','+++ b/sample.txt','@@ -1 +1 @@','-before','+after',''].join(String.fromCharCode(10))}}}),
        record(6,'external_diff.decided',{approvalId:'external_diff_edit',toolCallId:tool.toolCallId,artifactId:'sample-diff',
          decision:'approve',result:'applied',applied:true,disposedSandbox:false,changedPaths:['sample.txt'],worktreePath:workspace.rootDir}),
        record(7,'run.finished',{reason:'external_agent_conversation_completed'})];
      const frame = (kind, data) => ['event: '+kind,'data: '+JSON.stringify(data),'',''].join(String.fromCharCode(10));
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({start(stream) {
        const events = records => records.map(item => frame('agent_event',item)).join('');
        const releaseReceipt = () => stream.enqueue(encoder.encode(frame('send_receipt',receipt)+events(live)+frame('run_decisions',decisions)));
        if (config.streamAcrossNavigation) {
          // Reattachment reads exactly the journal that supplied the live SSE frames.
          window.__sendPartialAnswer = text => {
            const delta = record(4,'tool.stdout',{...tool,chunk:JSON.stringify({
              format:'codevalanche.assistant_delta.v1',itemId:'in-progress',text,done:false,
            })});
            live.push(delta);
            stream.enqueue(encoder.encode(events([delta])));
          };
          window.__cancelAfterReturn = () => {
            const end = [record(5,'run.cancel.requested',{reason:'user'}),record(6,'run.cancelled',{reason:'user'})];
            const journal = [...live,...end], state = replay(journal);
            window.__boundSendFinished = {ok:true,runId,state,events:journal};
            if (!window.__boundSendLetGo) {
              stream.enqueue(encoder.encode(events(end)+frame('final_response',{
                ...envelope,state,headSeq:journal.length,nativeTerminalOutcome:'cancelled',
              })));
              stream.close();
            }
            return {ok:true,requestId:'cancel-receipt',runId,stoppedRunId:runId,state,
              queuePause:{attempted:true,paused:true,error:null}};
          };
        }
        if (config.steerAuthority) {
          // A steer joins a live turn after the assistant row, never in the pre-run history.
          window.__publishSteerMessage = () => {
            steerEntry = {...entry('desktop-run-steer:'+runId+':'+steerMessageId,'user','Keep the next change small.',null),
              createdAt:new Date().toISOString()};
            window.__revision();
          };
          window.__publishSteerPickup = () => {
            const pickup = record(4,'tool.stdout',{...tool,chunk:buildCodevalancheHarnessSteerPickedUpEnvelope({
              source:'codex_cli',runId,messageId:steerMessageId,deliveredTurnId:'turn-1',turnId:'turn-1',sameTurn:true,
              evidence:{kind:'model_output_after_delivery',outputsAfterDelivery:1},pickedUpAt:new Date().toISOString(),
            })});
            stream.enqueue(encoder.encode(events([pickup])));
          };
          window.__publishLateSteerDelivery = () => {
            const delivery = record(5,'tool.stdout',{...tool,chunk:buildCodevalancheHarnessSteerDeliveredEnvelope({
              source:'codex_cli',runId,messageId:steerMessageId,turnId:'turn-1',deliveredAt:steerEntry.createdAt,
            })});
            // The Codex userMessage echo identifies which steer the next text answers.
            const echo = record(6,'tool.stdout',{...tool,chunk:JSON.stringify({
              schema:'codevalanche.harness_semantic_event.v1',harnessId:'codex',eventType:'item/completed',
              raw:{type:'item/completed',item:{type:'userMessage',id:'item_steer',clientId:steerMessageId,
                content:[{type:'text',text:steerEntry.body}]}},
            })});
            const delta = record(7,'tool.stdout',{...tool,chunk:JSON.stringify({
              format:'codevalanche.assistant_delta.v1',itemId:'steer-witness',text:'Assistant output after delivery.',done:false,
            })});
            stream.enqueue(encoder.encode(events([delivery,echo,delta])));
          };
        }
        if(config.holdBoundReceipt)window.__releaseBoundReceipt=releaseReceipt;
        else releaseReceipt();
        if (config.concurrentQueueSettlement) window.__failBoundSend = () => {
          window.__directFailed = true;
          const failure = { code:'fixture_failure', message:'The new native run failed.' };
          const failed = [...live, record(4,'run.failed',{reason:'process_exited',error:failure})];
          stream.enqueue(encoder.encode(events(failed.slice(live.length)) + frame('final_response',{
            ...envelope,ok:false,state:replay(failed),headSeq:4,error:failure.code,nativeTerminalOutcome:'failed',
          })));
          stream.close();
        };
        window.__finishBoundSend = () => {
          window.__boundSendFinished = {ok:true,runId,state:replay(finished),events:finished};
          // Off screen, the window let this stream go: the end is read from the run's own events.
          if (window.__boundSendLetGo) return;
          stream.enqueue(encoder.encode(events(finished.slice(live.length))+frame('final_response',{
            ...envelope,state:replay(finished),headSeq:finished.length,finalText:'Updated the sample.',
          })));
          stream.close();
        };
        window.__boundSendReads = () => window.__boundSendFinished ?? {ok:true,runId,state:replay(live),events:live};
      },cancel(){window.__boundSendLetGo=true}}),{headers:{'content-type':'text/event-stream'}});
    }

    let createdConversation, admittedReceipt, permissionWrites=0, boundSendCount=0;
    const pausedQueues=new Set();
    const queueDate = '2026-11-13T02:00:00Z';
    function queuedSteerRow(rowId, id, body) {
      return { rowId, revision: 1, snapshotSha256: 'a'.repeat(64), actor: 'owner-fixture',
        createdAt: queueDate, updatedAt: queueDate, idempotencyKey: id,
        payload: { id, body, modelId: 'codex:gpt-6.1-terra', modelChoice: terra, attachments: [], createdAt: queueDate } };
    }
    let queuedSteerSnapshot = {
      workspaceId: workspace.id, conversationId: 'coordinator', queueGeneration: 'pqg_f1', sequence: 10,
      rows: [queuedSteerRow('pqr_neighbor', 'neighbor-prompt', 'Second follow-up stays in the queue')], claims: [],
      steering: [{ ...queuedSteerRow('pqr_discard', 'discard-prompt', 'Discard only this uncertain follow-up'),
        delivery: { state: 'steering', steerId: 'steer-discard', deliveryId: 'discard-prompt.r1', runId: 'run-old',
          reservedAt: queueDate, outcome: 'unresolved' } }],
      dispatchPaused: true, dispatchPauseReason: 'stopped', migration: null, capabilities: { liveInterjection: true },
    };
    const formerRun = 'run-previous-claim';
    const claimRow = queuedSteerRow('pqr_previous_claim','previous-claim','The previous queued run');
    const nextRow = queuedSteerRow('pqr_after_direct','after-direct','The next queued message');
    let claimCleared = false, redundantPause = false, newerSettlementSnapshot = null;
    function concurrentSnapshot() {
      return { workspaceId:workspace.id,conversationId:'coordinator',queueGeneration:'pqg_f1',sequence:redundantPause?13:window.__directFailed?12:claimCleared?11:10,
        rows:window.__directFailed?[nextRow]:[],steering:[],migration:null,capabilities:{liveInterjection:true},
        claims:claimCleared?[]:[{...claimRow,delivery:{state:'claimed',claimId:'claim-fixture',claimantId:'claimant-fixture',startedAt:queueDate,serverRunId:formerRun,serverRunKind:'desktop_agent'}}],
        dispatchPaused:!!window.__directFailed,...(window.__directFailed?{dispatchPauseReason:redundantPause?'stopped':'previous_failed'}:{}),
      };
    }
    function settlementQueueSnapshot(newer) {
      const row = queuedSteerRow('pqr_next_revision','next-revision',newer ? 'The revised queued message' : 'The old queued wording');
      return { ...concurrentSnapshot(), sequence:newer?12:11, claims:[], dispatchPaused:true, dispatchPauseReason:'stopped',
        rows:newer ? [{...row,revision:2,snapshotSha256:'b'.repeat(64)}]
          : [row,queuedSteerRow('pqr_removed','removed','A queued message already removed')],
      };
    }
    window.__publishNewerSettlementSnapshot = () => {
      newerSettlementSnapshot = settlementQueueSnapshot(true);
      window.__publishClaimCleared();
    };
    window.__publishClaimCleared = () => {
      claimCleared = true;
      publishAgentChatRunBoundary({conversationKey:workspace.id+':coordinator',runId:formerRun,settled:true});
    };
    // Observe the native event without wrapping the callback whose caller we measure.
    if (config.traceSend) {
      const preventDefault = Event.prototype.preventDefault;
      Event.prototype.preventDefault = function () {
        if (this.type === "submit") window.__sendEntryStack = new Error().stack;
        return preventDefault.call(this);
      };
    }
    window.fetch=async(url,init={})=>{
      url=String(url);const u=new URL(url,location.href),method=init.method||'GET';let body=null;try{body=JSON.parse(init.body)}catch{}
      window.__requests.push({url,method,body});
      if(config.traceStop&&u.pathname.endsWith("/cancel")&&method==="POST")window.__stopRequestStack=new Error().stack;
      if(config.traceSend&&u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')window.__sendRequestStack=new Error().stack;
      const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
      if(u.pathname==='/api/codevalanche-desktop/models'){const answer={ok:true,models:structuredClone(models),defaultModelId:models[0].id,connections:[],configuredConnectionInventory:{entries:[]}};if(window.__holdNextModels){window.__holdNextModels=false;return new Promise(resolve=>window.__heldModels.push(()=>resolve(json(answer))))}return json(answer)}
      if(u.pathname==='/api/codevalanche-desktop/permissions'){
        const h=u.searchParams.get('harnessId');const profile=(id,native)=>({id,label:id,description:id,allowed:true,native});
        return json({ok:true,harnessId:h,providerSupported:true,profiles:h==='claude-code'?[profile('default',{permissionMode:'default'}),profile('bypassPermissions',{permissionMode:'bypassPermissions'})]:[profile(':read-only',{permissions:':read-only'}),profile(':danger-full-access',{permissions:':danger-full-access'})]});
      }
      const workerReport=u.pathname.match(/conversations\\/(worker-[^/]+)\\/report$/);
      if(workerReport){const answer={ok:true,report:report(workerReport[1],true),agentLoopHistory:[]};if((config.holdWorkerA||window.__holdNextWorkerReport)&&workerReport[1]==='worker-a'){window.__holdNextWorkerReport=false;return new Promise(resolve=>window.__heldReports.push(()=>resolve(json(answer))))};return json(answer)}
      if(config.permissionReceipt&&u.pathname==='/api/codevalanche/workspaces/workspace-fixture/conversations'&&method==='POST'){
        const lostFirstResponse = config.permissionReceipt==='replayed' && !createdConversation;
        if(!createdConversation || createdConversation.key!==body.idempotencyKey){
          const id=config.reenterDuringCreation && createdConversation ? 'cwc_fresh_fixture' : 'cwc_idem_fixture';
          createdConversation={key:body.idempotencyKey,receipt:{id,workspaceId:workspace.id,
            ...(config.permissionReceipt==='unknown' ? {} : {permissionMode:body.permissionMode})}};
        }
        const receipt=createdConversation.receipt;
        return new Promise((resolve,reject)=>{
          const release=(refused=false)=>{
            if(window.__releaseCreation===release)window.__releaseCreation=null;
            if(refused)resolve(Response.json({ok:false},{status:403}));
            else if(lostFirstResponse)reject(new TypeError('create response lost after persistence'));
            else resolve(json({ok:true,conversation:receipt}));
          };
          window.__releaseCreation=release;
          if(config.reenterDuringCreation)(window.__creationReceipts??=[]).push(release);
        });
      }
      if(config.permissionReceipt&&u.pathname==='/api/codevalanche/workspaces/workspace-fixture/conversations/cwc_idem_fixture'&&method==='PATCH'){
        permissionWrites++;
        if(config.rejectFirstPermissionWrite&&permissionWrites===1)return Response.json({ok:false},{status:403});
        if(config.holdFirstPermissionWrite&&permissionWrites===1)return new Promise(resolve=>{window.__releasePermissionWrite=()=>resolve(json({ok:true}));});
        return json({ok:true});
      }
      if(config.retryAdmitted&&u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST'){
        if(admittedReceipt)return boundSend(body, body.admissionKey===admittedReceipt.admissionKey ? admittedReceipt.runId : 'run-bound-edited');
        admittedReceipt={runId:'run-bound-send',admissionKey:body.admissionKey,workspaceId:body.workspace.id,
          workspaceRoot:body.workspace.rootRef.slice('local:'.length),conversationId:body.workspace.conversationId,incidentId:body.incidentId,
          received:true,scheduledSeq:null,claimSeq:null,deliveredSeq:null,terminalSeq:null,stopRequestedSeq:null,stopConfirmedSeq:null};
        const refusal=()=>Response.json({ok:false,requestId:'dispatch-error',runId:admittedReceipt.runId,incidentId:body.incidentId,
          error:'run_owner_unavailable',receipt:admittedReceipt},{status:503});
        return config.stopBeforeAdmittedRetry ? new Promise(resolve=>{window.__releaseDispatchRefusal=()=>resolve(refusal())}) : refusal();
      }
      if(config.retryAdmitted&&u.pathname==='/api/codevalanche-desktop/agent/admissions/receipt')return json({ok:true,status:'accepted',...admittedReceipt});
      if(config.boundSend&&u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')
        return boundSend(body,config.inspectAdmissionOwnership?'run-c14-'+(++boundSendCount):undefined);
      if (config.streamAcrossNavigation && window.__boundSendReads && u.pathname.includes('/agent/runs')) {
        const {runId,events,state} = window.__boundSendReads();
        const root = '/api/codevalanche-desktop/agent/runs';
        if (method==='POST' && u.pathname===root+'/'+runId+'/cancel') return json(window.__cancelAfterReturn());
        if (method==='GET' && u.pathname===root+'/'+runId+'/control')
          return json({ok:true,runId,control:{status:window.__boundSendFinished?'cancelled':'running',headSeq:events.length}});
        if (method==='GET' && u.pathname===root) {
          const conversationId = u.searchParams.get('conversationId');
          return json({ok:true,runs:conversationId && conversationId!=='coordinator'?[]:[
            {runId,workspaceId:workspace.id,conversationId:'coordinator',status:state.status,lastSeq:events.length,lastTs:events.at(-1).ts},
          ]});
        }
      }
      if((config.holdBoundReceipt||config.stopBeforeAdmittedRetry)&&u.pathname==='/api/codevalanche-desktop/agent/runs/run-bound-send/cancel'&&method==='POST')return json({
        ok:true,requestId:'cancel-receipt',runId:'run-bound-send',stoppedRunId:'run-bound-send',state:{status:'cancel_requested'},
      });
      if (config.concurrentQueueSettlement && u.pathname === '/api/codevalanche/workspaces/workspace-fixture/prompt-queue') {
        if (body?.kind === 'pause') redundantPause = true;
        if (config.queueSettlementSnapshotRace && body?.kind === 'complete_claim') {
          const response = json({ok:true,snapshot:settlementQueueSnapshot(false)});
          return new Promise(resolve => { window.__releaseQueueSettlementResponse = () => resolve(response); });
        }
        return json({ok:true,snapshot:newerSettlementSnapshot ?? concurrentSnapshot()});
      }
      if (config.concurrentQueueSettlement && u.pathname === '/api/codevalanche-desktop/agent/runs/'+formerRun+'/events') {
        const record = (seq, kind, payload) => ({...event(seq,kind,payload),runId:formerRun});
        const previous = [record(1,'run.started',{actor:{id:subject.userId,kind:'local_user'},workspace:{id:workspace.id,rootRef:'local:C:/isolated/fixture',conversationId:'coordinator'},engine:{selectedModelId:'codex:gpt-6.1-terra',modelChoice:terra,source:'manual'},permissionMode:'ask',permissionSnapshot:[]}), record(2,'run.finished',{reason:'completed'})];
        return new Promise(resolve => { window.__releaseClaimRestore = () => resolve(json({ok:true,runId:formerRun,state:replay(previous),events:previous})); });
      }
      if (config.queuedSteerDiscard && u.pathname === '/api/codevalanche-desktop/agent/queued-steer' && method === 'POST') {
        return new Promise(resolve => {
          window.__releaseQueuedSteerDiscard = () => {
            const discarded = config.queuedSteerDiscard === 'discarded';
            if (discarded) queuedSteerSnapshot = { ...queuedSteerSnapshot, sequence: 11, steering: [] };
            resolve(json({ ok: discarded, status: config.queuedSteerDiscard, reason: discarded ? null : 'stale_sequence',
              body: 'Discard only this uncertain follow-up', messageId: null, createdAt: null, snapshot: queuedSteerSnapshot }));
          };
        });
      }
      if (config.queuedSteerDiscard && u.pathname === '/api/codevalanche/workspaces/workspace-fixture/prompt-queue'
        && method === 'GET' && u.searchParams.get('conversationId') === 'coordinator') {
        return json({ ok: true, snapshot: queuedSteerSnapshot });
      }
      if((config.holdBoundReceipt||config.retryAdmitted||config.windowTransition)&&u.pathname==='/api/codevalanche/workspaces/workspace-fixture/prompt-queue'){
        const conversationId=body?.conversationId??u.searchParams.get('conversationId');
        if(body?.kind==='pause')pausedQueues.add(conversationId);
        const paused=pausedQueues.has(conversationId);
        return json({ok:true,snapshot:{workspaceId:workspace.id,conversationId,queueGeneration:'pqg_f1',sequence:paused?1:0,
          rows:[],claims:[],steering:[],dispatchPaused:paused,...(paused?{dispatchPauseReason:'stopped'}:{})}});
      }
      if(u.pathname==='/api/codevalanche-desktop/agent/runs'&&method==='POST')return json({ok:false,error:'fixture_stop_after_observed_admission'});
      if(u.pathname==='/api/codevalanche-desktop/agent/runs')return json({ok:true,runs:stage==='old'?[]:[{runId:'run-new',workspaceId:workspace.id,conversationId:'worker-a',status:stage==='finished'?'finished':'running_external_agent',lastSeq:stage==='finished'?6:4,lastTs:'2026-11-13T02:00:01Z'}]});
      if(window.__answerSteer&&method==='POST'&&u.pathname.endsWith('/agent/runs/run-bound-send/steer'))return json(await window.__answerSteer(body));
      if(u.pathname.endsWith('/harness-turn'))return json({ok:true,kept:false,running:false,runId:null});
      if(config.holdBoundReceipt&&u.pathname.endsWith('/agent/runs/run-bound-send/events')){const read=window.__boundSendReads();return json({...read,requestId:'bound-events',events:read.events.filter(e=>e.seq>Number(u.searchParams.get('afterSeq')||0))})}
      if(u.pathname.includes('/agent/runs/run-new/events')&&!u.pathname.endsWith('/stream')){const events=journal();return json({ok:true,runId:'run-new',state:replay(events),events:events.filter(e=>e.seq>Number(u.searchParams.get('afterSeq')||0))})}
      if(u.pathname.endsWith('/agent/runs/run-new/control'))return json({ok:true,runId:'run-new',control:{status:stage==='finished'?'finished':'running',headSeq:stage==='finished'?6:4}});
      if(u.pathname.endsWith('/stream'))return new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'text/event-stream'}});
      if(config.queuedRows&&u.pathname.endsWith('/prompt-queue')&&method==='GET')return json({ok:true,snapshot:{workspaceId:workspace.id,conversationId:'coordinator',queueGeneration:'pqg_f1',sequence:1,dispatchPaused:true,rows:config.queuedRows,claims:[],steering:[]}});
      if(config.projectFile&&u.pathname==='/api/codevalanche/auth/session'&&method==='GET')return json({ok:true,session:subject});
      if(config.projectFile&&u.pathname==='/api/codevalanche/workspaces/workspace-fixture/studio-ui-state')return json({ok:true,composerDrafts:{},draftRevision:null,...(method==='GET'?config.projectFile:{})});
      if(u.pathname.endsWith('/studio-ui-state'))return json({ok:true,state:{version:1,lastModelPreference:{modelId:models[0].id,reasoningEffort:null},workspaces:{},composerDrafts:{}}});
      return json({ok:true,goals:[],activeGoal:null,entries:[],runs:[],presets:[],plan:[],requests:[],state:null});
    };
    writeStoredAppModelPreference({modelId:models[0].id,reasoningEffort:null});
    if(config.projectFile)void refreshCodevalancheSession();
    const base={composerDraftStorageSubject:subject,workspaces:[workspace],selectedWorkspace:workspace,previewSession:null,workspaceModelPreference:null,selectedPath:null,intakeReport:null,agentLoopHistory:[],activityLedger:null,latestReviewCompare:null,latestReviewRunId:null,latestWorkspaceSnapshotId:null,setError:e=>window.__errors.push(e),onConversationRunStateChange:(id,state)=>window.__outcomes.push([id,state]),children:()=>null};
    function App(){const[target,setTarget]=React.useState(null),[owner,setOwner]=React.useState(subject),[revision,setRevision]=React.useState(0),[context,setContext]=React.useState({});window.__context=value=>setContext(value);window.__openWorker=(id='worker-a')=>setTarget(id);window.__changeOwner=()=>setOwner({tenantId:'tenant-other',userId:'owner-other'});window.__revision=()=>setRevision(n=>n+1);window.__advance=(next)=>{stage=next;taskRevision++;setRevision(n=>n+1)};window.__progress=()=>{taskRevision++;setRevision(n=>n+1)};React.useEffect(()=>{window.__ready=true},[]);const props={...base,composerDraftStorageSubject:owner,selectedWorkspace:{...workspace,updatedAt:'2026-11-13T00:00:0'+revision+'Z'}};const coordinator={workspaceId:workspace.id,conversationId:'coordinator',workspaceName:'Fixture',overview:{coordinatorConversationId:'coordinator',lifecycle:'active',threads:[],tasks:[{assignmentId:'agent-a',conversationId:'worker-a',taskRevision,assignmentRevision:taskRevision,state:stage==='running'?'working':'done',nativeWorking:stage==='running'}]},refresh(){},openThread(){},requestModelPicker(){},modelPickerOpened(){},onSettings(){},onOpenFile(){}};return <CodevalancheStudioCoordinatorContext.Provider value={{...coordinator,...context}}><div style={{display:"flex",alignItems:"flex-end",height:850,width:1200}}><AgentChatContainer {...props} conversationId="coordinator" conversation={report('coordinator')}/>{target?<section style={{position:'relative',display:'flex',flexDirection:'column',overflow:'hidden',minHeight:0,width:600,height:700}}><CodevalancheStudioProjectWorkerPanel {...props} target={{...owner,workspaceId:workspace.id,coordinatorConversationId:'coordinator',conversationId:target,title:target}} controls={null}/></section>:null}</div></CodevalancheStudioCoordinatorContext.Provider>}
    ${wire ? windowContractEntry : ""}
    ${extra}
    const content = <TooltipProvider><App/>{config.queuedSteerDiscard ? <SonnerToastHost/> : null}</TooltipProvider>;
    createRoot(document.getElementById('root')).render(${wire ? "<StaticApplicationProviders fastBoot={false}>{content}</StaticApplicationProviders>" : "content"});
  ` })
}

const editorFor=(page: import('@playwright/test').Page,id:string)=>page.getByTestId('composer-'+id).locator('textarea[aria-haspopup=listbox]')
/** Everything React had to do with what already happened is on screen. */
const painted=(page: import('@playwright/test').Page)=>page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))

let fixtureBundle: Promise<string> | undefined
let browser: Browser | undefined

after(async () => { await browser?.close() })

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0], config = {}) {
  // The bundle has the same inputs for every case. The case config belongs to its own page.
  let script = await (fixtureBundle ??= fixtureScript())
  if ("inspectAdmissionOwnership" in config && config.inspectAdmissionOwnership) {
    const anchor = "const pendingSends = readStartedSends(materializingDraftsRef);"
    assert.equal(script.split(anchor).length, 2, "mount reads the real admission map at its owner")
    script = script.replace(anchor, `${anchor}
      globalThis.__c14FirstAdmissionOwner ??= pendingSends;
      globalThis.__readAdmissionOwnership = () => ({
        sameOwner: globalThis.__c14FirstAdmissionOwner === pendingSends,
        keys: [...pendingSends.keys()],
      });`)
  }
  if ("holdDraftClear" in config) for (const phase of ["before-admission", "admitted"]) {
    const clear = `input.clearSubmittedComposerDraft(draft, runContext, "${phase}")`
    assert.equal(script.split(clear).length, 2, "the run lifecycle empties the box at one place per phase")
    script = script.replace(clear, `await globalThis.__beforeDraftClear?.("${phase}");\n${clear}`)
  }
  browser ??= await chromium.launch({ headless: true })
  // The fixture is 850 px tall. In a 720 px window the DOCUMENT could scroll, and it did, by 24 px, one run in
  // fourteen (measured 28 Nov 2026: window.scrollY 130 -> 106, nothing in the layout moved). The app's window
  // never scrolls (the Studio viewport is exactly the window), so the fixture's window fits its content too.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  t.after(() => context.close())
  const page = await context.newPage()
  await page.route('**/codevalanche-mark-light.svg',route=>route.fulfill({path:'public/codevalanche-mark-light.svg'}))
  await page.route('**/companions/*.png',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64')}))
  await page.addInitScript(value => { (window as any).__fixtureConfig=value }, config)
  const {errors} = await openCodevalancheChromiumBundle(t, script, {page,origin:'http://127.0.0.1:45117'})
  const conversationId = "permissionReceipt" in config ? "draft-new" : "coordinator"
  await page.waitForFunction(id => {
    const panel = (window as any).__panels?.[id]
    return panel && panel.chatModelsStatus !== "loading"
  }, conversationId, { timeout: 10_000 })
  await page.addStyleTag({content:await motionRegressionCss()})
  return {page,errors}
}

test("a stale Studio window keeps the refused draft through a new engine generation without resubmitting", async t => {
  browser ??= await chromium.launch({ headless: true })
  await exerciseMessageWindowTransition(t, browser, fixtureScript)
})

test("a stale Studio window reports a queue outage after 409 and recovers without resending in the same window", async t => {
  browser ??= await chromium.launch({ headless: true })
  await exerciseQueueRecovery(t, browser, fixtureScript)
})

test("P03: an existing conversation's Send skips the worker guard and reaches the native POST", async t => {
  const { page, errors } = await mount(t, { traceSend: true })
  const message = "Check the selected conversation."
  const permission = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }
  await page.waitForFunction(() => (window as any).__panels.coordinator.nativePermissionPolicyReady)
  await page.evaluate(value => (window as any).__panels.coordinator.onSelectNativePermission(value), permission)
  await editorFor(page, "coordinator").fill(message)
  await page.getByTestId("composer-coordinator").locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__requests.some(({ url, method }: any) =>
    url === "/api/codevalanche-desktop/agent/runs" && method === "POST"))

  const result = await page.evaluate(() => ({
    stack: (window as any).__sendEntryStack as string,
    requestStack: (window as any).__sendRequestStack as string,
    sends: (window as any).__requests.filter(({ url, method }: any) =>
      url === "/api/codevalanche-desktop/agent/runs" && method === "POST").map(({ body }: any) => body),
  }))
  assert.equal(result.sends.length, 1)
  const [send] = result.sends
  assert.equal(send.workspace.conversationId, "coordinator")
  assert.equal(send.acceptedPrompt, message)
  assert.equal(send.engine.modelChoice.connectionId, "codex-fixture")
  assert.deepEqual(send.nativePermission, permission)
  assert.ok(send.admissionKey)
  assert.deepEqual(errors, [])
  t.diagnostic(result.stack)
  t.diagnostic(result.requestStack)
  assert.match(result.stack, /at (?:Object\.)?handleRunAgentLoop\b/u)
  assert.doesNotMatch(result.stack, /at (?:Object\.)?(?:submitWithFigmaContext|decideRunAgentLoop)\b/u, "Send decides in one frame (P03 S3)")
  assert.doesNotMatch(result.stack, /at (?:Object\.)?handleComposerFormSubmit\b/u, "the submitted form hands the prepared draft straight to the run entry")
  assert.match(result.stack, /at (?:Object\.)?handleRunAgentLoop\b[^\n]*\n\s*at (?:processDispatchQueue|executeDispatch)\b/u, "React dispatches straight to the run entry")
  assert.match(result.requestStack, /startCodevalancheAgentStudioExternalRun/u)
  assert.doesNotMatch(result.requestStack, /requestCodevalancheAgentStudioSend/u)
  assert.equal(result.stack.match(/at (?:Object\.)?handleRunAgentLoop\b/gu)?.length, 1,
    "only the submit entry owns the ordinary click before admission")
})

test("P03: a failed textarea read keeps the form and the draft without an unhandled rejection", async t => {
  const { page, errors } = await mount(t)
  const editor = editorFor(page, "coordinator")
  await editor.fill("Keep these words on a failed preparation.")
  const before = await editor.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement
    const saved = Object.getOwnPropertyDescriptor(textarea, "value")
    const state = window as any
    state.__rejections = []
    window.addEventListener("unhandledrejection", event => state.__rejections.push(String(event.reason)))
    const previous = state.__errors.length
    let reads = 0
    Object.defineProperty(textarea, "value", { configurable: true, get() {
      reads++
      if (saved) Object.defineProperty(textarea, "value", saved)
      else Reflect.deleteProperty(textarea, "value")
      throw new Error("synthetic textarea read")
    } })
    const cancelled = !textarea.form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))
    return { previous, reads, cancelled }
  })
  assert.equal(before.reads, 1)
  assert.equal(before.cancelled, true)
  assert.equal(await editor.inputValue(), "Keep these words on a failed preparation.")
  await page.waitForFunction(previous => (window as any).__errors.length > previous, before.previous, { timeout: 5000 })
    .catch(cause => { throw new Error("The composer did not report the failed draft read", { cause }) })
  const result = await page.evaluate(() => {
    const state = window as any
    return { rejections: state.__rejections, errorCount: state.__errors.length,
      sends: state.__requests.filter((r: any) => r.method === "POST" && r.url.endsWith("/runs")).length }
  })
  assert.deepEqual(result, { rejections: [], errorCount: before.previous + 1, sends: 0 })
  assert.deepEqual(errors, [])
})

test("a terminal native worker keeps Send under the pointer and submits only its own captured authority",async t=>{
  const {page,errors}=await mount(t)
  await editorFor(page,'coordinator').fill('Coordinator untouched')
  await page.evaluate(()=>(window as any).__openWorker())
  await editorFor(page,'worker-a').fill('Worker next request')
  await page.evaluate(()=>(window as any).__advance('running'))
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===true,undefined,{timeout:5000})
  const send=page.getByTestId('composer-worker-a').locator('button[type=submit]')
  const before=await send.boundingBox();assert.ok(before)
  await page.evaluate(()=>(window as any).__advance('finished'))
  await page.waitForFunction(()=>(window as any).__panels['worker-a'].isRunningAgent===false,undefined,{timeout:8000})
  const after=await send.boundingBox();assert.ok(after)
  assert.ok(Math.abs(before.x-after.x)<=1&&Math.abs(before.y-after.y)<=1,JSON.stringify({before,after}))
  assert.equal(await page.evaluate(()=>window.scrollY),0,'the window itself never scrolls, as in the app')
  await page.mouse.click(before.x+before.width/2,before.y+before.height/2)
  await page.waitForFunction(()=>(window as any).__requests.some((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST'))
  const requests=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').map((r:any)=>r.body))
  assert.equal(requests.length,1)
  assert.equal(requests[0].workspace.conversationId,'worker-a')
  assert.equal(requests[0].engine.modelChoice.modelId,'claude-sonnet-5-5')
  assert.equal(requests[0].engine.modelChoice.connectionId,'claude-fixture')
  assert.equal(requests[0].nativePermission.value,'bypassPermissions')
  assert.equal(await editorFor(page,'coordinator').inputValue(),'Coordinator untouched')
  assert.equal(await page.evaluate(()=>(window as any).__requests.filter((r:any)=>/cancel|steer/.test(r.url)&&r.method!=='GET').length),0)
  await editorFor(page,'coordinator').press('Enter')
  await page.waitForFunction(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST').length===2)
  const keyboard=await page.evaluate(()=>(window as any).__requests.filter((r:any)=>r.url==='/api/codevalanche-desktop/agent/runs'&&r.method==='POST')[1].body)
  assert.equal(keyboard.workspace.conversationId,'coordinator')
  assert.equal(keyboard.engine.modelChoice.modelId,'gpt-6.1-terra')
  assert.deepEqual(errors,[])
})

test("a bound Send keeps Stop during live decisions and keeps the applied diff after native finish", async t => {
  const { page, errors } = await mount(t, { boundSend: true })
  const editor = editorFor(page, "coordinator")
  const stop = page.getByTestId("composer-coordinator").getByTestId("composer-stop-mark")
  await editor.fill("Update the sample through Studio Send.")
  await editor.press("Enter")
  await page.waitForFunction(() => {
    const projection = (window as any).__panels.coordinator.desktopAgentProjection
    return projection?.runId === "run-bound-send" && projection.status === "running_external_agent"
  }, undefined, { timeout: 8_000 })
  const during = await page.evaluate(() => (window as any).__panels.coordinator.desktopAgentProjection.nativeRunStatus ?? null)
  assert.equal(await stop.isVisible(), true)

  await page.evaluate(() => (window as any).__finishBoundSend())
  await page.waitForFunction(() => {
    const projection = (window as any).__panels.coordinator.desktopAgentProjection
    return projection?.runId === "run-bound-send" && projection.status === "external_diff_decided"
  }, undefined, { timeout: 8_000 })
  const after = await page.evaluate(() => {
    const projection = (window as any).__panels.coordinator.desktopAgentProjection
    return { status: projection.nativeRunStatus ?? null, diff: projection.externalDiffDecision?.result }
  })
  assert.equal(await stop.isVisible(), false)
  assert.deepEqual(errors, [])
  assert.deepEqual({ during, after }, { during: "running", after: { status: "finished", diff: "applied" } })
})

test("a native Steer pickup cannot follow the old owner into the same mounted conversation", async t => {
  const { page, errors } = await mount(t, { boundSend: true, steerAuthority: true })
  const composer = page.getByTestId("composer-coordinator")
  const message = composer.getByText("Keep the next change small.", { exact: true })
  const steerRow = composer.getByTestId("studio-chat-message-with-steer-receipt")
    .and(composer.locator('[data-transcript-message-id="desktop-run-steer:run-bound-send:native-steer-a"]'))
  const readReceipt = steerRow.getByText("Read by the agent", { exact: true })
  const prompt = "Start an authorized run."
  const answer = "Assistant output after delivery."
  const receipts = () => page.evaluate(() => (window as any).__panels.coordinator.followUpSteers)
  const pickup = {
    conversationKey: "workspace-fixture:coordinator", runId: "run-bound-send",
    messageId: "native-steer-a", state: "picked_up", sameTurn: true,
  }
  await editorFor(page, "coordinator").fill(prompt)
  await editorFor(page, "coordinator").press("Enter")
  await page.waitForFunction(() => {
    const panel = (window as any).__panels.coordinator
    return panel.desktopAgentProjection?.status === "running_external_agent"
      && panel.localEntries.some((entry: any) => entry.role === "assistant"
        && entry.runId === "run-bound-send" && Date.parse(entry.createdAt) < Date.now())
  })
  assert.deepEqual(await page.evaluate(() => (window as any).__requests
    .filter(({ url, method }: any) => url === "/api/codevalanche-desktop/agent/runs" && method === "POST")
    .map(({ body }: any) => [body.workspace.conversationId, body.acceptedPrompt])), [["coordinator", prompt]])

  assert.equal(await page.evaluate(() => (window as any).__renderedOwner), "owner-fixture")
  assert.equal(await message.count(), 0, "the steer is not part of the pre-run transcript")
  await page.evaluate(() => (window as any).__publishSteerMessage())
  await message.waitFor()
  assert.deepEqual(await receipts(), [])
  assert.equal(await steerRow.count(), 0)
  await page.evaluate(() => (window as any).__publishSteerPickup())
  await readReceipt.waitFor()
  assert.equal(await readReceipt.count(), 1)
  assert.equal(await steerRow.getByText("Keep the next change small.", { exact: true }).count(), 1)
  assert.deepEqual(await receipts(), [pickup])
  assert.equal(await steerRow.getAttribute("data-mid-run-phase"), "read")

  await page.evaluate(() => (window as any).__publishLateSteerDelivery())
  const response = composer.getByText(answer, { exact: true })
  await response.waitFor()
  assert.deepEqual(await composer.getByText(prompt, { exact: true }).or(message).or(response).allTextContents(),
    [prompt, "Keep the next change small.", answer])
  assert.deepEqual(await receipts(), [pickup], "late delivery does not undo a native pickup")
  assert.equal(await steerRow.getAttribute("data-mid-run-phase"), "read")
  assert.equal(await readReceipt.count(), 0, "the passing label disappears once the answer is below the message")

  await page.evaluate(() => (window as any).__changeOwner())
  await page.waitForFunction(() => (window as any).__renderedOwner === "owner-other")
  await message.waitFor()
  assert.equal(await page.evaluate(() => (window as any).__mounts.coordinator), 1)
  assert.equal(await message.count(), 1, "the shared transcript still contains the original steer")
  assert.deepEqual(await receipts(), [], "the current owner has no native pickup for the shared transcript row")
  assert.equal(await steerRow.count(), 0)
  assert.deepEqual(errors, [])
})

test("a late queued settlement cannot turn a later native failure into a second queue pause", async t => {
  const { page, errors } = await mount(t, { boundSend: true, concurrentQueueSettlement: true })
  await page.waitForFunction(() => {
    const w = window as any
    return w.__releaseClaimRestore && w.__panels.coordinator.queuedPrompts.some((row: any) => row.queueDelivery?.serverRunId === "run-previous-claim")
  }, undefined, { timeout: 8_000 })
  await page.evaluate(() => (window as any).__publishClaimCleared())
  await page.waitForFunction(() => (window as any).__panels.coordinator.queuedPrompts.length === 0, undefined, { timeout: 8_000 })

  const editor = editorFor(page, "coordinator")
  await editor.fill("Start after the queue has settled.")
  await editor.press("Enter")
  await page.waitForFunction(() => {
    const projection = (window as any).__panels.coordinator.desktopAgentProjection
    return projection?.runId === "run-bound-send" && projection.status === "running_external_agent"
  }, undefined, { timeout: 8_000 })
  await page.evaluate(() => (window as any).__releaseClaimRestore())
  await page.waitForFunction(() => (window as any).__requests.some(({ body }: any) => body?.kind === "complete_claim"), undefined, { timeout: 8_000 })
  const afterRestore = await page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const panel = (window as any).__panels.coordinator
    return { runId: panel.desktopAgentProjection?.runId, status: panel.desktopAgentProjection?.status, running: panel.isRunningAgent }
  })
  t.diagnostic("projection while the newer native Send is still open " + JSON.stringify(afterRestore))

  await page.evaluate(() => (window as any).__failBoundSend())
  await page.waitForFunction(() => {
    const w = window as any
    return w.__panels.coordinator.desktopAgentProjection?.nativeRunStatus === "failed"
      && w.__outcomes.at(-1)?.[1] === "idle"
  }, undefined, { timeout: 8_000 })
  const posts = await page.evaluate(() => (window as any).__requests.filter(({ method }: any) => method === "POST"))
  assert.equal(posts.filter(({ url }: any) => url === "/api/codevalanche-desktop/agent/runs").length, 1)
  assert.deepEqual(posts.filter(({ body }: any) => body?.kind === "complete_claim").map(({ body }: any) => body.serverRunId),
    ["run-previous-claim"], "the late settlement is a replay for the previous queued run")
  assert.equal(posts.filter(({ body }: any) => body?.kind === "pause").length, 0,
    "the native run already settled the queue for its own failure")
  assert.deepEqual(afterRestore, { runId: "run-bound-send", status: "running_external_agent", running: true },
    "the old queue read cannot replace the projection of the native Send still attached here")
  assert.deepEqual(errors, [])
})

test("a late queue settlement keeps the newer visible row and revision", async t => {
  const { page, errors } = await mount(t, { concurrentQueueSettlement: true, queueSettlementSnapshotRace: true })
  const rows = page.getByTestId("composer-coordinator").getByTestId("codevalanche-queued-message")
  const revised = rows.getByText("The revised queued message", { exact: true })
  const earlier = rows.getByText("The old queued wording", { exact: true })
  const removed = rows.getByText("A queued message already removed", { exact: true })
  await page.waitForFunction(() => typeof (window as any).__releaseClaimRestore === "function", undefined, { timeout: 8_000 })
  await page.evaluate(() => (window as any).__releaseClaimRestore())
  await page.waitForFunction(() => typeof (window as any).__releaseQueueSettlementResponse === "function", undefined, { timeout: 8_000 })
  await page.evaluate(() => (window as any).__publishNewerSettlementSnapshot())
  await revised.waitFor({ timeout: 8_000 })
  assert.equal(await rows.count(), 1, "the newer authority snapshot has one row before the older response arrives")
  const completed = await page.evaluate(() => (window as any).__outcomes.filter(([, state]: string[]) => state === "completed").length)
  await page.evaluate(() => (window as any).__releaseQueueSettlementResponse())
  await page.waitForFunction(count => (window as any).__outcomes.filter(([, state]: string[]) => state === "completed").length > count, completed, { timeout: 8_000 })
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  const posts = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) => url.includes("/prompt-queue") && method === "POST"))
  assert.deepEqual(posts.map(({ body }: any) => [body.kind, body.serverRunId]), [["complete_claim", "run-previous-claim"]])
  assert.deepEqual({ latest: await revised.count(), earlier: await earlier.count(), removed: await removed.count() },
    { latest: 1, earlier: 0, removed: 0 }, "an older queue snapshot cannot replace a revision or restore a removed row")
  assert.deepEqual(errors, [])
})

for (const edited of [false, true]) test(`a received Send that could not dispatch ${edited ? "gets a new key after editing the words" : "keeps its exact command for explicit retry after remount"}`, async t => {
  const { page, errors } = await mount(t, { retryAdmitted: true })
  const editor = editorFor(page, "coordinator")
  const message = "Retry this exact message after native dispatch fails."
  const sendBodies = () => page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    url === "/api/codevalanche-desktop/agent/runs" && method === "POST").map(({ body }: any) => body))
  await editor.fill(message)
  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__requests.some(({ url, method }: any) =>
    url === "/api/codevalanche-desktop/agent/runs" && method === "POST"), undefined, { timeout: 8_000 })
  await page.waitForFunction(() => {
    const panel = (window as any).__panels.coordinator
    return !panel.isRunningAgent && !panel.isPendingInitialStartNow()
  }, undefined, { timeout: 8_000 })
  assert.equal(await editor.inputValue(), message)
  const [first] = await sendBodies()
  await page.evaluate(() => (window as any).__remountPrimary())
  await page.waitForFunction(() => (window as any).__mounts.coordinator === 2)
  assert.equal(await editor.inputValue(), message)
  assert.deepEqual(await sendBodies(), [first], "restore does not send again without a press")
  if (edited) await editor.fill(`${message} This is an edit.`)
  await editor.press("Enter")
  await page.waitForFunction(runId => (window as any).__panels.coordinator.desktopAgentProjection?.runId === runId,
    edited ? "run-bound-edited" : "run-bound-send", { timeout: 8_000 })
  const sends = await sendBodies()
  assert.equal(sends.length, 2)
  if (edited) {
    assert.notEqual(sends[1].admissionKey, first.admissionKey)
    assert.equal(sends[1].acceptedPrompt, `${message} This is an edit.`)
  } else assert.deepEqual(sends[1], first, "the retry preserves the exact native command, including its key, settings and timestamp")
  await page.evaluate(() => (window as any).__finishBoundSend())
  assert.deepEqual(errors, [])
})

test("P03: an ordinary pointer Stop reaches the visible run directly after Send", async t => {
  const { page, errors } = await mount(t, { traceStop: true, boundSend: true, holdBoundReceipt: true })
  const editor = editorFor(page, "coordinator")
  await editor.fill("Stop only this turn.")
  await editor.press("Enter")
  await page.waitForFunction(() => Boolean((window as any).__releaseBoundReceipt))
  await page.evaluate(() => (window as any).__releaseBoundReceipt())
  await page.waitForFunction(() => (window as any).__panels.coordinator.desktopAgentProjection?.runId === "run-bound-send")
  await page.getByTestId("composer-coordinator").getByTestId("playlist-composer-stop").click()
  await page.waitForFunction(() => Boolean((window as any).__stopRequestStack), undefined, { timeout: 4_000 })
  const { stack, posts } = await page.evaluate(() => ({
    stack: (window as any).__stopRequestStack as string,
    posts: (window as any).__requests.filter(({ url, method }: any) =>
      method === "POST" && (url === "/api/codevalanche-desktop/agent/runs" || url.endsWith("/cancel"))),
  }))
  t.diagnostic(stack)
  assert.deepEqual(posts.map(({ url }: any) => url), ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/runs/run-bound-send/cancel"])
  assert.ok(posts[1].body.pressedAt)
  assert.equal(posts[1].body.reason, "user")
  assert.equal(stack.match(/at handleStopAgentRun\b/gu)?.length, 1)
  assert.match(stack, /at requestCodevalancheRoute\b[^\n]*\n\s*at handleStopAgentRun\b[^\n]*\n\s*at (?:processDispatchQueue|executeDispatch)\b/u)
  await page.evaluate(() => (window as any).__finishBoundSend())
  assert.deepEqual(errors, [])
})

test("Stop pressed before an admitted dispatch error cancels the exact run without adopting or sending it again", async t => {
  const { page, errors } = await mount(t, { retryAdmitted: true, stopBeforeAdmittedRetry: true })
  const editor = editorFor(page, "coordinator")
  const message = "Stop this reserved run before dispatch."
  await editor.fill(message)
  await editor.press("Enter")
  await page.waitForFunction(() => Boolean((window as any).__releaseDispatchRefusal), undefined, { timeout: 8_000 })
  await page.getByTestId("composer-coordinator").getByTestId("playlist-composer-stop").press("Space")
  await page.evaluate(() => (window as any).__releaseDispatchRefusal())
  await page.waitForFunction(() => !(window as any).__panels.coordinator.isPendingInitialStartNow(), undefined, { timeout: 8_000 })
  const posts = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && (url === "/api/codevalanche-desktop/agent/runs" || url.endsWith("/cancel"))))
  assert.deepEqual(posts.map(({ url }: any) => url), ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/runs/run-bound-send/cancel"])
  assert.equal(posts[1].body.reason, "user")
  assert.equal(await editor.inputValue(), message)
  assert.equal(await page.evaluate(() => Object.entries(localStorage).some(([key, value]) =>
    key.startsWith("codevalanche-desktop:agent-run:workspace-fixture:coordinator:") && value === "run-bound-send")), false)
  assert.deepEqual(errors, [])
})

for (const transition of ["provider-refresh", "account-switch", "navigation"] as const) {
  test(`a held native receipt preserves only the authorized Stop through ${transition}`, async t => {
    const { page, errors } = await mount(t, { boundSend: true, holdBoundReceipt: true })
    const editor = editorFor(page, "coordinator")
    await editor.fill("Hold the native receipt after this Send.")
    await editor.press("Enter")
    await page.waitForFunction(() => Boolean((window as any).__releaseBoundReceipt), undefined, { timeout: 8_000 })
    if (transition !== "navigation") {
      await page.getByTestId("composer-coordinator").getByTestId("playlist-composer-stop").press("Space")
      await page.waitForFunction(() => (window as any).__requests.some(({ url, method, body }: any) =>
        url.endsWith("/prompt-queue") && method === "POST" && body.kind === "pause" && body.conversationId === "coordinator"),
      undefined, { timeout: 8_000 })
    }
    assert.equal(await page.evaluate(() => (window as any).__requests.filter(({ url }: any) => url.endsWith("/cancel")).length), 0)
    if (transition === "provider-refresh") {
      await page.evaluate(() => window.dispatchEvent(new Event("codevalanche-desktop-provider-runtime-changed")))
      assert.equal(await page.evaluate(() => (window as any).__renderedOwner), "owner-fixture")
    } else if (transition === "account-switch") {
      await page.evaluate(() => (window as any).__changeOwner())
      await page.waitForFunction(() => (window as any).__renderedOwner === "owner-other")
    } else {
      await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
      await page.getByTestId("composer-sibling").waitFor()
    }
    await page.evaluate(() => (window as any).__releaseBoundReceipt())
    await page.waitForFunction(() => Object.entries(localStorage).some(([key, value]) =>
      key.startsWith("codevalanche-desktop:agent-run:workspace-fixture:coordinator:") && value === "run-bound-send"),
    undefined, { timeout: 8_000 })
    const requests = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
      method === "POST" && (url === "/api/codevalanche-desktop/agent/runs" || url.endsWith("/cancel"))))
    await page.evaluate(() => (window as any).__finishBoundSend())
    assert.equal(requests[0]?.body.workspace.conversationId, "coordinator")
    assert.deepEqual(requests.map(({ url }: any) => url), [
      "/api/codevalanche-desktop/agent/runs",
      ...(transition === "provider-refresh" ? ["/api/codevalanche-desktop/agent/runs/run-bound-send/cancel"] : []),
    ])
    if (transition === "provider-refresh") assert.equal(requests[1]?.body.reason, "user")
    assert.deepEqual(errors, [])
  })
}

for (const scenario of ["confirmed", "changed", "replayed", "unknown"] as const) {
  test(`first Send writes only the required mode when the permission receipt is ${scenario}`, async t => {
    const { page, errors } = await mount(t, { permissionReceipt: scenario })
    await page.waitForFunction(() => (window as any).__panels["draft-new"].nativePermissionPolicyReady)
    await page.evaluate(() => (window as any).__panels["draft-new"].onSelectNativePermission({
      contractId: "codex", value: ":read-only", native: { permissions: ":read-only" },
    }))
    const editor = editorFor(page, "draft-new")
    await editor.fill("First Send with saved permission.")
    await editor.press("Enter")
    const waitForCreation = () => page.waitForFunction(() => Boolean((window as any).__releaseCreation), undefined, { timeout: 8_000 })
    await waitForCreation()
    if (scenario === "replayed") {
      await page.evaluate(() => (window as any).__releaseCreation())
      await page.waitForFunction(() => !(window as any).__panels["draft-new"].isPendingInitialStartNow())
      assert.equal(await editor.inputValue(), "First Send with saved permission.")
    }
    if (scenario === "changed" || scenario === "replayed") {
      await page.evaluate(() => (window as any).__panels["draft-new"].onSelectNativePermission({
        contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" },
      }))
    }
    if (scenario === "replayed") {
      await editor.press("Enter")
      await waitForCreation()
    }
    await page.evaluate(() => (window as any).__releaseCreation())
    await page.waitForFunction(() => (window as any).__requests.some(({ url, method }: any) =>
      url === "/api/codevalanche-desktop/agent/runs" && method === "POST"), undefined, { timeout: 8_000 })
    const requests = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
      method === "POST" && ["/api/codevalanche/workspaces/workspace-fixture/conversations", "/api/codevalanche-desktop/agent/runs"].includes(url)
      || method === "PATCH" && url === "/api/codevalanche/workspaces/workspace-fixture/conversations/cwc_idem_fixture"))
    const creates = requests.filter(({ url, method }: any) => method === "POST" && url.endsWith("/conversations"))
    const [create, retry] = creates
    const updates = requests.filter(({ method }: any) => method === "PATCH")
    const [send] = requests.filter(({ url }: any) => url.endsWith("/runs"))
    const finalMode = scenario === "changed" || scenario === "replayed" ? ":danger-full-access" : ":read-only"
    const expectedSteps = scenario === "replayed" ? ["create", "create"] : ["create"]
    if (scenario !== "confirmed") expectedSteps.push("permission")
    const steps = requests.map(({ url, method }: any) => method === "PATCH" ? "permission" : url.endsWith("/runs") ? "run" : "create")
    assert.deepEqual(steps, [...expectedSteps, "run"])
    assert.equal(create.body.permissionMode, ":read-only")
    assert.match(create.body.idempotencyKey, /^studio-send:/u)
    if (retry) {
      assert.equal(retry.body.idempotencyKey, create.body.idempotencyKey)
      assert.equal(retry.body.permissionMode, finalMode)
    }
    assert.equal(send.body.workspace.conversationId, "cwc_idem_fixture")
    assert.equal(send.body.nativePermission.value, finalMode)
    assert.deepEqual(updates.map(({ body }: any) => body.permissionMode), scenario === "confirmed" ? [] : [finalMode])
    assert.deepEqual(errors, [])
  })
}

test("C1.5: a late creation receipt leaves a reopened New task ready for its own Send", async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "confirmed", boundSend: true, followCreatedConversation: true, reenterDuringCreation: true,
  })
  const first = "The previous New task was already submitted."
  const next = "Send these new words to a different conversation."
  const draft = page.getByTestId("composer-draft-new")
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await editorFor(page, "draft-new").fill(first)
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => Boolean((window as any).__releaseCreation))

  await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
  await editorFor(page, "sibling").fill("Keep the sibling open to its own draft.")
  await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
  await editorFor(page, "draft-new").fill(next)
  await page.evaluate(() => (window as any).__releaseCreation())
  await page.waitForFunction(() => (window as any).__draftSendOutcome !== undefined)
  assert.equal(await page.evaluate(() => (window as any).__draftSendOutcome), "accepted", "the message was sent before the person left")

  assert.equal(await editorFor(page, "draft-new").inputValue(), next)
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => Boolean((window as any).__releaseCreation))
  await page.evaluate(() => (window as any).__releaseCreation())
  await page.getByTestId("composer-cwc_fresh_fixture").waitFor()

  const { requests, pushed } = await page.evaluate(() => ({
    requests: (window as any).__requests.filter(({ url, method }: any) => method === "POST"
      && ["/api/codevalanche/workspaces/workspace-fixture/conversations", "/api/codevalanche-desktop/agent/runs"].includes(url)),
    pushed: (window as any).__routePushes,
  }))
  assert.deepEqual(requests.map(({ url }: any) => url), [
    "/api/codevalanche/workspaces/workspace-fixture/conversations",
    "/api/codevalanche-desktop/agent/runs",
    "/api/codevalanche/workspaces/workspace-fixture/conversations",
    "/api/codevalanche-desktop/agent/runs",
  ])
  const [{ body: oldCreate }, { body: oldSend }, { body: newCreate }, { body: send }] = requests
  assert.equal(oldSend.workspace.conversationId, "cwc_idem_fixture")
  assert.equal(oldSend.acceptedPrompt, first)
  assert.equal(oldSend.nativePermission.value, ":read-only")
  assert.equal(oldCreate.initialPrompt, first)
  assert.equal(newCreate.initialPrompt, next)
  assert.notEqual(newCreate.idempotencyKey, oldCreate.idempotencyKey)
  assert.equal(newCreate.idempotencyKey, `studio-send:${send.admissionKey}`)
  assert.equal(send.workspace.conversationId, "cwc_fresh_fixture")
  assert.equal(send.acceptedPrompt, next)
  assert.equal(send.nativePermission.value, ":read-only")
  assert.deepEqual(pushed, ["/studio?workspaceId=workspace-fixture&conversationId=cwc_fresh_fixture"])
  assert.deepEqual(errors, [])
})

test("C1.5: a reopened New task can Send while the creation it left is still waiting", async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "confirmed", boundSend: true, followCreatedConversation: true, reenterDuringCreation: true,
  })
  const draft = page.getByTestId("composer-draft-new")
  const editor = editorFor(page, "draft-new")
  const first = "Start the first New task."
  const next = "Start a separate New task."
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await editor.fill(first)
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__creationReceipts?.length === 1)

  await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
  await editorFor(page, "sibling").waitFor()
  await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
  await editor.fill(next)
  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__creationReceipts.length === 2, undefined, { timeout: 8_000 })

  await page.evaluate(() => (window as any).__creationReceipts[0]())
  await page.waitForFunction(() => (window as any).__draftSendOutcome === "accepted")
  await page.evaluate(() => (window as any).__creationReceipts[1]())
  await page.getByTestId("composer-cwc_fresh_fixture").waitFor()
  const requests = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && ["/api/codevalanche/workspaces/workspace-fixture/conversations", "/api/codevalanche-desktop/agent/runs"].includes(url)))
  assert.equal(requests.length, 4)
  const [{ body: oldCreate }, { body: newCreate }, { body: oldSend }, { body: send }] = requests
  assert.equal(oldSend.workspace.conversationId, "cwc_idem_fixture")
  assert.equal(oldSend.acceptedPrompt, first)
  assert.equal(oldCreate.initialPrompt, first)
  assert.equal(newCreate.initialPrompt, next)
  assert.notEqual(newCreate.idempotencyKey, oldCreate.idempotencyKey)
  assert.equal(newCreate.idempotencyKey, `studio-send:${send.admissionKey}`)
  assert.equal(send.workspace.conversationId, "cwc_fresh_fixture")
  assert.equal(send.acceptedPrompt, next)
  assert.deepEqual(errors, [])
})

test("C1.5: a refused creation reports only in the New task that still owns it", async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "confirmed", boundSend: true, followCreatedConversation: true, reenterDuringCreation: true,
    showCreationErrors: true,
  })
  const draft = page.getByTestId("composer-draft-new")
  const editor = editorFor(page, "draft-new")
  const current = "This is the New task still on screen."
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  const left = "This New task is about to be left."
  await editor.fill(left)
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__creationReceipts?.length === 1)

  await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
  await editorFor(page, "sibling").waitFor()
  await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
  await editor.fill(current)
  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__creationReceipts.length === 2)

  const alert = page.getByTestId("creation-error-banner").getByRole("alert")
  await page.evaluate(() => (window as any).__creationReceipts[0](true))
  await page.waitForFunction(() => (window as any).__draftSendSettlements?.length === 1)
  assert.deepEqual(await page.evaluate(() => (window as any).__errors.filter(Boolean)), [],
    "the retired creation cannot report its refusal in the current draft")
  assert.equal(await alert.count(), 0)
  await page.evaluate(() => (window as any).__creationReceipts[1](true))
  await alert.waitFor()
  await page.waitForFunction(() => (window as any).__draftSendSettlements.length === 2)
  assert.match(await alert.innerText(), /Could not create conversation \(403\)/u)
  // Neither message has a conversation: the current one is back in its box, never joined to the one that was left.
  await page.waitForFunction(words => [...document.querySelectorAll("textarea")].some(box => box.value === words), current)

  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__creationReceipts.length === 3)
  await page.evaluate(() => (window as any).__creationReceipts[2]())
  await page.getByTestId("composer-cwc_fresh_fixture").waitFor()
  const requests = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && (url.endsWith("/conversations") || url === "/api/codevalanche-desktop/agent/runs")))
  assert.equal(requests.length, 4)
  const [{ body: oldCreate }, { body: activeCreate }, { body: retry }, { body: send }] = requests
  assert.notEqual(activeCreate.idempotencyKey, oldCreate.idempotencyKey)
  assert.equal(retry.idempotencyKey, activeCreate.idempotencyKey, "the same words are the same message")
  assert.equal(retry.idempotencyKey, `studio-send:${send.admissionKey}`)
  assert.equal(send.workspace.conversationId, "cwc_fresh_fixture")
  assert.equal(send.acceptedPrompt, current)
  assert.deepEqual(errors, [])
})

test("C1.5: a refused permission write leaves New task ready to retry the same draft", async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "unknown", boundSend: true, followCreatedConversation: true,
    showCreationErrors: true, rejectFirstPermissionWrite: true,
  })
  const draft = page.getByTestId("composer-draft-new")
  const editor = editorFor(page, "draft-new")
  const message = "Retry this New task after its permission can be saved."
  const releaseCreation = async () => {
    await page.waitForFunction(() => Boolean((window as any).__releaseCreation))
    await page.evaluate(() => (window as any).__releaseCreation())
  }
  const getRequests = () => page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && (url.endsWith("/conversations") || url === "/api/codevalanche-desktop/agent/runs")
    || method === "PATCH" && url.endsWith("/conversations/cwc_idem_fixture")))
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await editor.fill(message)
  await draft.locator("button[type=submit]").click()
  await releaseCreation()
  await page.getByTestId("creation-error-banner").getByRole("alert").waitFor()
  await page.waitForFunction(() => !(window as any).__panels["draft-new"].isPendingInitialStartNow())
  assert.deepEqual((await getRequests()).map(({ method }: any) => method), ["POST", "PATCH"])
  assert.equal(await editor.inputValue(), message)

  await draft.locator("button[type=submit]").click()
  await releaseCreation()
  await page.getByTestId("composer-cwc_idem_fixture").waitFor()
  const requests = await getRequests()
  assert.deepEqual(requests.map(({ method }: any) => method), ["POST", "PATCH", "POST", "PATCH", "POST"])
  const [{ body: first }, { body: failedWrite }, { body: retry }, { body: acceptedWrite }, { body: send }] = requests
  assert.deepEqual(retry, first)
  assert.deepEqual(failedWrite, { permissionMode: ":read-only" })
  assert.deepEqual(acceptedWrite, failedWrite)
  assert.equal(retry.idempotencyKey, `studio-send:${send.admissionKey}`)
  assert.equal(send.workspace.conversationId, "cwc_idem_fixture")
  assert.equal(send.acceptedPrompt, message)
  assert.deepEqual(send.nativePermission, { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } })
  assert.deepEqual(errors, [])
})

for (const retired of [false, true]) {
  const title = retired
    ? "a message whose New task was left keeps its own permission while a write is pending"
    : "a New task applies its own updated permission while a write is pending"
  test(`C1.9: ${title}`, async t => {
    const { page, errors } = await mount(t, {
      permissionReceipt: "unknown", boundSend: true, followCreatedConversation: true,
      reenterDuringCreation: true, holdFirstPermissionWrite: true,
    })
    const draft = page.getByTestId("composer-draft-new")
    const editor = editorFor(page, "draft-new")
    const choose = async (mode: string) => {
      await draft.getByTestId("codevalanche-native-permission-picker").click()
      await page.locator(`[role="menuitemradio"][data-permission-mode="${mode}"]`).click()
    }
    await choose(":read-only")
    await editor.fill("Write the permission for this New task only.")
    await draft.locator("button[type=submit]").click()
    await page.waitForFunction(() => Boolean((window as any).__releaseCreation))
    await page.evaluate(() => (window as any).__releaseCreation())
    await page.waitForFunction(() => Boolean((window as any).__releasePermissionWrite))

    if (retired) {
      await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
      await editorFor(page, "sibling").waitFor()
      await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
      await editor.fill("Keep this other draft separate.")
    }
    await choose(":danger-full-access")
    assert.equal(await draft.getByTestId("codevalanche-native-permission-picker").getAttribute("data-permission-mode"), ":danger-full-access")
    await page.evaluate(() => (window as any).__releasePermissionWrite())
    await page.waitForFunction(() => (window as any).__draftSendSettlements?.length === 1)
    if (!retired) await page.getByTestId("composer-cwc_idem_fixture").waitFor()

    const observed = await page.evaluate(() => ({
      writes: (window as any).__requests.filter(({ url, method }: any) => method === "PATCH" && url.endsWith("/conversations/cwc_idem_fixture"))
        .map(({ body }: any) => body.permissionMode),
      sent: (window as any).__requests.filter(({ url, method }: any) => method === "POST" && url === "/api/codevalanche-desktop/agent/runs")
        .map(({ body }: any) => ({ conversationId: body.workspace.conversationId, nativePermission: body.nativePermission })),
      outcome: (window as any).__draftSendSettlements[0],
    }))
    assert.deepEqual(observed.writes, retired ? [":read-only"] : [":read-only", ":danger-full-access"])
    const mode = retired ? ":read-only" : ":danger-full-access"
    assert.deepEqual(observed.sent, [{ conversationId: "cwc_idem_fixture", nativePermission: {
      contractId: "codex", value: mode, native: { permissions: mode },
    } }])
    assert.equal(observed.outcome, "accepted")
    if (retired) assert.equal(await editor.inputValue(), "Keep this other draft separate.")
    assert.deepEqual(errors, [])
  })
}

for (const left of [false, true]) test(`C1.1: ${left ? "a late native receipt cannot reopen the New task that the user left" : "a native receipt opens the conversation while its New task is still on screen"}`, async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "confirmed", boundSend: true, holdBoundReceipt: true,
    followCreatedConversation: true, reenterDuringCreation: true,
  })
  const draft = page.getByTestId("composer-draft-new")
  const editor = editorFor(page, "draft-new")
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await editor.fill("Start the original New task.")
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => Boolean((window as any).__releaseCreation))
  await page.evaluate(() => (window as any).__releaseCreation())
  await page.waitForFunction(() => Boolean((window as any).__releaseBoundReceipt))

  const newer = "Keep typing in this other New task."
  if (left) {
    await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
    await editorFor(page, "sibling").waitFor()
    await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
    await editor.fill(newer)
  }
  await page.evaluate(() => (window as any).__releaseBoundReceipt())
  await page.waitForFunction(() => Object.entries(localStorage).some(([key, value]) =>
    key.startsWith("codevalanche-desktop:agent-run:workspace-fixture:cwc_idem_fixture:") && value === "run-bound-send"))

  assert.deepEqual(await page.evaluate(() => (window as any).__routePushes),
    left ? [] : ["/studio?workspaceId=workspace-fixture&conversationId=cwc_idem_fixture"])
  if (left) assert.equal(await editor.inputValue(), newer)
  else await page.getByTestId("composer-cwc_idem_fixture").waitFor()
  await page.evaluate(() => (window as any).__finishBoundSend())
  const [send] = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && url === "/api/codevalanche-desktop/agent/runs"))
  assert.equal(send.body.workspace.conversationId, "cwc_idem_fixture")
  assert.equal(send.body.acceptedPrompt, "Start the original New task.")
  assert.deepEqual(errors, [])
})

test("C1.10: returning from a running conversation starts an independent New task", async t => {
  const { page, errors } = await mount(t, {
    permissionReceipt: "confirmed", boundSend: true, holdBoundReceipt: true,
    followCreatedConversation: true, reenterDuringCreation: true,
  })
  const draft = page.getByTestId("composer-draft-new")
  const editor = editorFor(page, "draft-new")
  await draft.getByTestId("codevalanche-native-permission-picker").click()
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  await editor.fill("Start the first New task.")
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => Boolean((window as any).__releaseCreation))
  await page.evaluate(() => (window as any).__releaseCreation())
  await page.waitForFunction(() => Boolean((window as any).__releaseBoundReceipt))
  await page.evaluate(() => (window as any).__releaseBoundReceipt())
  await page.getByTestId("composer-cwc_idem_fixture").waitFor()

  await page.evaluate(() => (window as any).__navigatePrimary("draft-new"))
  await editor.fill("Start a new conversation while the first one runs.")
  assert.equal(await draft.getByTestId("playlist-composer-stop").count(), 0)
  await draft.locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__creationReceipts?.length === 2, undefined, { timeout: 8_000 })
  const { creates, commands } = await page.evaluate(() => ({
    creates: (window as any).__requests.filter(({ url, method }: any) => method === "POST" && url.endsWith("/conversations")),
    commands: (window as any).__requests.filter(({ url, method }: any) => method === "POST" && url.includes("/agent/runs")),
  }))
  assert.deepEqual(creates.map(({ body }: any) => body.initialPrompt), [
    "Start the first New task.",
    "Start a new conversation while the first one runs.",
  ])
  assert.notEqual(creates[0].body.idempotencyKey, creates[1].body.idempotencyKey)
  assert.deepEqual(commands.map(({ url, body }: any) => [url, body.workspace.conversationId]), [
    ["/api/codevalanche-desktop/agent/runs", "cwc_idem_fixture"],
  ])
  await page.evaluate(() => (window as any).__finishBoundSend())
  assert.deepEqual(errors, [])
})

test("C1.10: a finished Send leaves the returning conversation ready for a new Send", async t => {
  const { page, errors } = await mount(t, { boundSend: true })
  const composer = page.getByTestId("composer-coordinator")
  const editor = editorFor(page, "coordinator")
  const message = "Run this deliberate request again after the first finishes."
  const siblingDraft = "Keep this other conversation's draft."
  const readSavedDraft = () => page.evaluate(() => (window as any).__readStoredDraft("coordinator"))
  const navigate = (id: string) => page.evaluate(id => (window as any).__navigatePrimary(id), id)
  const waitForDraft = (id: string, body: string) => page.waitForFunction(({ id, body }) =>
    document.querySelector<HTMLTextAreaElement>(`[data-testid="composer-${id}"] textarea[aria-haspopup=listbox]`)?.value === body,
  { id, body }, { timeout: 8_000 })
  const nativeSends = () => page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && url === "/api/codevalanche-desktop/agent/runs").map(({ body }: any) => body))
  await editor.fill(message)
  const initialDraft = await readSavedDraft()
  assert.equal(initialDraft?.body, message)
  assert.match(initialDraft.attachmentBatchId, /^cab_/u)

  await navigate("sibling")
  await editorFor(page, "sibling").fill(siblingDraft)
  await navigate("coordinator")
  await waitForDraft("coordinator", message)
  assert.equal((await readSavedDraft()).attachmentBatchId, initialDraft.attachmentBatchId)
  await composer.locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__panels.coordinator.desktopAgentProjection?.status === "running_external_agent")
  await page.evaluate(() => (window as any).__finishBoundSend())
  await page.waitForFunction(() => {
    const panel = (window as any).__panels.coordinator
    return panel.desktopAgentProjection?.nativeRunStatus === "finished" && !panel.isPendingInitialStartNow() && !panel.isRunningAgent
  })

  await navigate("sibling")
  await waitForDraft("sibling", siblingDraft)
  await navigate("coordinator")
  await waitForDraft("coordinator", "")
  assert.equal(await composer.getByTestId("playlist-composer-stop").count(), 0)
  await editor.fill(message)
  await composer.locator("button[type=submit]").click()
  await page.waitForFunction(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && url === "/api/codevalanche-desktop/agent/runs").length === 2, undefined, { timeout: 8_000 })
  const sent = await nativeSends()
  assert.deepEqual(sent.map((body: any) => [body.workspace.conversationId, body.acceptedPrompt]), [
    ["coordinator", message], ["coordinator", message],
  ])
  assert.notEqual(sent[0].admissionKey, sent[1].admissionKey)
  assert.deepEqual(errors, [])
})

test("C1.4: twenty conversation changes release terminal Send keys and keep the next Send scoped", async t => {
  const { page, errors } = await mount(t, { boundSend: true, inspectAdmissionOwnership: true })
  const targets = ["coordinator", ...Array.from({ length: 19 }, (_, index) => `conversation-${index + 1}`), "coordinator"]
  const readOwnership = () => page.evaluate(() => (window as any).__readAdmissionOwnership())
  const readSends = () => page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
    method === "POST" && url === "/api/codevalanche-desktop/agent/runs").map(({ body }: any) => body))
  const admissionKeys = new Set<string>()
  const messageFor = (index: number) => `Send ${index + 1} belongs to ${targets[index]}.`

  assert.deepEqual(await readOwnership(), { sameOwner: true, keys: [] })
  for (const [index, conversationId] of targets.entries()) {
    if (index > 0) await page.evaluate(id => (window as any).__navigatePrimary(id), conversationId)
    const composer = page.getByTestId(`composer-${conversationId}`)
    await editorFor(page, conversationId).fill(messageFor(index))
    await composer.locator("button[type=submit]").click({ timeout: 8_000 })
    const runId = `run-c14-${index + 1}`
    await page.waitForFunction(({ conversationId, runId }) => {
      const projection = (window as any).__panels[conversationId]?.desktopAgentProjection
      return projection?.runId === runId && projection.nativeRunStatus === "running"
    }, { conversationId, runId }, { timeout: 8_000 })
    const sends = await readSends()
    assert.equal(sends.length, index + 1)
    const send = sends[index]
    assert.equal(send.workspace.conversationId, conversationId)
    assert.equal(send.acceptedPrompt, messageFor(index))
    assert.ok(send.admissionKey && !admissionKeys.has(send.admissionKey))
    admissionKeys.add(send.admissionKey)
    assert.deepEqual(await readOwnership(), {
      sameOwner: true, keys: [JSON.stringify([`workspace-fixture:${conversationId}`, send.admissionKey])],
    })

    await page.evaluate(() => (window as any).__finishBoundSend())
    await page.waitForFunction(({ conversationId, runId }) => {
      const panel = (window as any).__panels[conversationId]
      return panel?.desktopAgentProjection?.runId === runId && panel.desktopAgentProjection.nativeRunStatus === "finished"
        && !panel.isRunningAgent && !panel.isPendingInitialStartNow() && (window as any).__readAdmissionOwnership().keys.length === 0
    }, { conversationId, runId }, { timeout: 8_000 })
    assert.deepEqual(await readOwnership(), { sameOwner: true, keys: [] })
  }
  assert.deepEqual((await readSends()).map((body: any) => [body.workspace.conversationId, body.acceptedPrompt]),
    targets.map((conversationId, index) => [conversationId, messageFor(index)]))
  assert.deepEqual(errors, [])
  t.diagnostic("20 navigation changes, 21 distinct admission keys, pending map 1 while active and 0 after each terminal event.")
})

for (const outcome of ["discarded", "uncertain"] as const) {
  test(`an unconfirmed queued Steer waits for the authority before removing its row (${outcome})`, async t => {
    const { page, errors } = await mount(t, { queuedSteerDiscard: outcome })
    const panel = page.getByTestId("composer-coordinator")
    const prompts = panel.getByTestId("codevalanche-queued-message")
    const targetText = "Discard only this uncertain follow-up"
    const target = prompts.filter({ hasText: targetText })
    const neighbor = prompts.filter({ hasText: "Second follow-up stays in the queue" })
    const announcement = page.getByTestId("studio-feedback-announcement")
    const readSurface = () => page.evaluate(() => {
      const panelProps = (window as any).__panels.coordinator
      const neighborPrompt = panelProps.queuedPrompts.find((prompt: { id: string }) => prompt.id === "neighbor-prompt")
      return { neighborPrompt, transcript: panelProps.conversation.entries, localEntries: panelProps.localEntries }
    })
    await target.waitFor({ state: "visible", timeout: 8_000 })
    await neighbor.waitFor({ state: "visible", timeout: 8_000 })
    await panel.getByText("Original completed answer", { exact: true }).waitFor({ state: "visible", timeout: 8_000 })
    assert.equal(await target.getAttribute("data-mid-run-phase"), "checking")
    const before = await readSurface()
    assert.ok(before.neighborPrompt)
    assert.equal(before.transcript.length, 2)

    await target.getByTestId("codevalanche-mid-run-message-menu-trigger").click({ timeout: 8_000 })
    await page.getByTestId("codevalanche-mid-run-message-menu-discard").click({ timeout: 8_000 })
    await page.waitForFunction(() => typeof (window as any).__releaseQueuedSteerDiscard === "function", undefined, { timeout: 8_000 })
    try {
      assert.equal(await target.isVisible(), true)
      assert.equal(await announcement.textContent(), "")
      assert.deepEqual(await readSurface(), before)
    } finally {
      await page.evaluate(() => (window as any).__releaseQueuedSteerDiscard())
    }

    if (outcome === "discarded") {
      await target.waitFor({ state: "detached", timeout: 8_000 })
      await announcement.getByText("Queued follow-up discarded", { exact: true }).waitFor({ state: "attached", timeout: 8_000 })
      assert.equal(await panel.getByText(targetText, { exact: true }).count(), 0)
    } else {
      await page.getByText(/result is unknown.*held out of the queue/).waitFor({ state: "visible", timeout: 8_000 })
      assert.equal(await target.isVisible(), true)
      assert.equal(await target.getAttribute("data-mid-run-phase"), "checking")
      assert.equal(await announcement.textContent(), "")
    }
    assert.equal(await neighbor.isVisible(), true)
    assert.equal(await panel.getByText("Original completed answer", { exact: true }).isVisible(), true)
    assert.deepEqual(await readSurface(), before)
    const posts = await page.evaluate(() => (window as any).__requests.filter(({ url, method }: { url: string; method: string }) =>
      method === "POST" && (url.startsWith("/api/codevalanche-desktop/agent/") || url.includes("/prompt-queue"))))
    assert.deepEqual(posts, [{ url: "/api/codevalanche-desktop/agent/queued-steer", method: "POST",
      body: { action: "discard", workspaceId: "workspace-fixture", conversationId: "coordinator", rowId: "pqr_discard", runId: "run-old" } }])
    t.diagnostic(JSON.stringify({ outcome, post: posts[0], rowRemains: await target.isVisible(), transcriptEntries: before.transcript.length }))
    assert.deepEqual(errors, [])
  })
}

/**
 * The engine's own answers while a run works: files and mode "now" on the steer
 * route are refused before any receipt (http/runs/controls.rs, service.rs);
 * words alone are accepted with one.
 */
async function mountWorkingRun(t: Parameters<typeof mount>[0], modelId = "codex:gpt-6.1-terra") {
  const { page, errors } = await mount(t, { boundSend: true })
  await page.evaluate(id => (window as any).__panels.coordinator.onSelectChatModelId(id), modelId)
  await page.waitForFunction(id => (window as any).__panels.coordinator.selectedChatModelId === id, modelId)
  await page.evaluate(() => {
    const w = window as any, next = window.fetch
    w.__engineLog = []; w.__engineRows = []
    let sequence = 0, paused = false
    window.fetch = (async (url: any, init: any = {}) => {
      const u = new URL(String(url), location.href), method = init.method || "GET"
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null
      if (u.pathname.endsWith("/prompt-queue")) {
        if (body?.kind === "pause") { sequence++; paused = w.__engineRows.length > 0 }
        if (body?.kind === "enqueue") {
          const now = new Date().toISOString()
          w.__engineLog.push("enqueue")
          w.__engineRows = [...w.__engineRows, { rowId: "pqr_" + ++sequence, revision: 1, snapshotSha256: "a".repeat(64), actor: "owner-fixture",
            createdAt: now, updatedAt: now, idempotencyKey: body.idempotencyKey, delivery: { state: "pending" }, payload: body.payload }]
        }
        return Response.json({ ok: true, snapshot: { workspaceId: "workspace-fixture", conversationId: body?.conversationId ?? u.searchParams.get("conversationId"),
          queueGeneration: "pqg_f1", sequence, rows: w.__engineRows, claims: [], steering: [], dispatchPaused: paused,
          ...(paused ? { dispatchPauseReason: "stopped" } : {}), migration: null, capabilities: { liveInterjection: true } } })
      }
      if (u.pathname.endsWith("/cancel")) {
        w.__engineLog.push("cancel")
        const runId = u.pathname.split("/").at(-2)
        return Response.json({ ok: true, requestId: "c", runId, stoppedRunId: runId, queuePause: { attempted: true, paused: true, error: null }, state: { runId, status: "cancelled" } })
      }
      if (u.pathname.endsWith("/steer") && method === "POST") {
        w.__engineLog.push("steer")
        const runId = u.pathname.split("/").at(-2)
        if (body.materials?.length) return Response.json({ ok: false, runId, error: "steer_materials_unsupported" }, { status: 400 })
        if (body.mode === "now") return Response.json({ ok: false, runId, error: "steer_now_unsupported" }, { status: 409 })
        w.__engineSteered = [...(w.__engineSteered ?? []), body.message]
        const sorted = (value: any): any => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object"
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value
        const sha256 = async (value: any) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
          new TextEncoder().encode(JSON.stringify(sorted(value))))), byte => byte.toString(16).padStart(2, "0")).join("")
        const run = w.__requests.find((request: any) => request.url === "/api/codevalanche-desktop/agent/runs" && request.method === "POST")
        const scope = { tenantId: "tenant-fixture", userId: "owner-fixture", workspaceId: "workspace-fixture", conversationId: "coordinator", runId, intentId: body.messageId }
        const now = new Date().toISOString()
        return Response.json({ ok: true, runId, receipt: { format: "codevalanche.steer_receipt.v1", scope, key: await sha256(scope),
          bodySha256: await sha256({ message: body.message, materials: [] }), message: body.message, materials: [],
          attemptId: "11111111-1111-4111-8111-111111111111", phase: "accepted", createdAt: now, refusal: null, projection: "pending",
          native: { harnessId: run.body.engine.modelChoice.harnessId, acceptedAt: now } } })
      }
      if (u.pathname.endsWith("/chat-attachments") && method === "POST") {
        w.__engineLog.push("upload")
        return Response.json({ ok: true, attachment: { id: "att-0", batchId: body.batchId, fileName: body.fileName, mimeType: body.mimeType, sizeBytes: 5, kind: "document" } })
      }
      return next(url, init)
    }) as any
  })
  const editor = editorFor(page, "coordinator")
  await editor.fill("First message.")
  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__panels.coordinator.desktopAgentProjection?.runId === "run-bound-send")
  return { page, errors, editor }
}

test("switching away from a streaming answer and back keeps both drafts through Stop and another return", async t => {
  const { page, errors } = await mount(t, { boundSend: true, holdBoundReceipt: true, streamAcrossNavigation: true })
  const editor = editorFor(page, "coordinator")
  const partial = "I am still reading the first change."
  const prompt = "Review the first change."
  const draftA = "Leave this follow-up unsent."
  const draftB = "A private note in the other conversation."
  const visit = async (id: string, expected: string) => {
    await page.evaluate(id => (window as any).__navigatePrimary(id), id)
    await page.waitForFunction(({ id, expected }) =>
      document.querySelector<HTMLTextAreaElement>(`[data-testid="composer-${id}"] textarea[aria-haspopup=listbox]`)?.value === expected,
    { id, expected }, { timeout: 8_000 })
    if (id === "sibling") {
      const sibling = page.getByTestId("composer-sibling")
      assert.equal(await sibling.getByText(partial, { exact: true }).count(), 0)
      assert.equal(await sibling.getByTestId("playlist-composer-stop").count(), 0)
      assert.equal(await page.evaluate(() => (window as any).__panels.sibling.isRunningAgent), false)
    }
  }
  const waitForLiveRun = () => page.waitForFunction(() => {
    const panel = (window as any).__panels.coordinator
    return panel.isRunningAgent && panel.desktopAgentProjection?.runId === "run-bound-send"
  }, undefined, { timeout: 8_000 })
  await editor.fill(prompt)
  await editor.press("Enter")
  await page.waitForFunction(() => Boolean((window as any).__releaseBoundReceipt))
  await page.evaluate(() => (window as any).__releaseBoundReceipt())
  await waitForLiveRun()
  await editor.fill(draftA)
  await editor.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange(6, 10))
  await page.evaluate(text => (window as any).__sendPartialAnswer(text), partial)
  const answer = page.getByTestId("composer-coordinator").getByText(partial, { exact: true })
  await answer.waitFor({ timeout: 8_000 })
  assert.deepEqual(await editor.evaluate(input => {
    const box = input as HTMLTextAreaElement
    return [document.activeElement === box, box.selectionStart, box.selectionEnd, box.value]
  }), [true, 6, 10, draftA])

  await visit("sibling", "")
  await editorFor(page, "sibling").fill(draftB)
  await visit("coordinator", draftA)
  await waitForLiveRun()
  await answer.waitFor({ timeout: 8_000 })
  assert.equal(await page.evaluate(() => (window as any).__requests.some((r: any) => r.url.endsWith("/cancel"))), false)
  await editor.press("Escape")
  await page.waitForFunction(() => {
    const w = window as any
    return w.__boundSendFinished?.state.status === "cancelled" && !w.__panels.coordinator.isRunningAgent
  }, undefined, { timeout: 8_000 })
  assert.equal(await editor.inputValue(), draftA)
  await visit("sibling", draftB)
  await visit("coordinator", draftA)
  const observed = await page.evaluate(() => {
    const w = window as any
    const commands = w.__requests.filter((r: any) => r.method === "POST"
      && (r.url.startsWith("/api/codevalanche-desktop/agent/") || r.body?.kind === "enqueue"))
    return { mounts: w.__mounts, running: w.__panels.coordinator.isRunningAgent,
      urls: commands.map((r: any) => r.url), sent: commands[0].body.acceptedPrompt,
      conversation: commands[0].body.workspace.conversationId, reason: commands[1]?.body?.reason }
  })
  assert.deepEqual(observed, {
    mounts: { coordinator: 1 }, running: false, sent: prompt, conversation: "coordinator", reason: "user",
    urls: ["/api/codevalanche-desktop/agent/runs", "/api/codevalanche-desktop/agent/runs/run-bound-send/cancel"],
  })
  assert.deepEqual(errors, [])
})

test("Stop with words in the box stops the run at once and leaves the words there, unsent", async t => {
  const { page, errors, editor } = await mountWorkingRun(t)
  await editor.fill("Leave the old folder alone.")
  await editor.press("Escape")
  await page.waitForFunction(() => (window as any).__engineLog.length > 0)
  assert.deepEqual(await page.evaluate(() => (window as any).__engineLog), ["cancel"], "one press stops the run; the words are neither steered nor queued")
  // The cancel answer is applied before the box is read.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await editor.inputValue(), "Leave the old folder alone.")
  assert.deepEqual(await page.evaluate(() => (window as any).__engineLog), ["cancel"])
  assert.deepEqual(errors, [])
})

test("a message with a file sent while the agent works waits in the queue, with its file", async t => {
  const { page, errors, editor } = await mountWorkingRun(t)
  const composer = page.getByTestId("composer-coordinator")
  await composer.locator("input[type=file]").first().setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("hello") })
  await page.waitForFunction(() => (window as any).__panels.coordinator.pendingAttachments?.[0]?.status === "ready")
  await editor.fill("Use this file.")
  await editor.press("Enter")
  await page.waitForFunction(() => (window as any).__engineLog.some((entry: string) => entry === "steer" || entry === "enqueue"))
  assert.deepEqual(await page.evaluate(() => (window as any).__engineLog), ["upload", "enqueue"])
  assert.deepEqual(await page.evaluate(() => (window as any).__engineRows.map(({ payload }: any) => [payload.body, payload.attachments.map((file: any) => file.id)])),
    [["Use this file.", ["att-0"]]])
  await composer.getByText("Use this file.").first().waitFor()
  assert.equal(await editor.inputValue(), "")
  assert.deepEqual(errors, [])
})

for (const [harnessId, modelId] of [["codex", "codex:gpt-6.1-terra"], ["claude-code", "claude:claude-sonnet-5-5"]] as const) {
  test(`words alone still go into the running turn with Enter, and to the queue with Ctrl+Enter (${harnessId})`, async t => {
    const { page, errors, editor } = await mountWorkingRun(t, modelId)
    assert.equal(await page.evaluate(() => (window as any).__requests.find((request: any) =>
      request.url === "/api/codevalanche-desktop/agent/runs" && request.method === "POST").body.engine.modelChoice.harnessId), harnessId)
    await editor.fill("Also change the README.")
    await editor.press("Enter")
    await page.waitForFunction(() => (window as any).__engineLog.length > 0)
    await page.waitForFunction(() => !(document.querySelector('[data-testid="composer-coordinator"]') as HTMLElement).innerText.includes("Sending"))
    assert.deepEqual(await page.evaluate(() => (window as any).__engineLog), ["steer"])
    assert.deepEqual(await page.evaluate(() => (window as any).__engineSteered), ["Also change the README."])
    assert.equal(await editor.inputValue(), "")
    assert.equal(await page.getByTestId("composer-coordinator").getByText("Not confirmed yet.").count(), 0)

    await editor.fill("Then run the tests.")
    await editor.press("Control+Enter")
    await page.waitForFunction(() => (window as any).__engineLog.length > 1)
    assert.deepEqual(await page.evaluate(() => (window as any).__engineLog), ["steer", "enqueue"])
    assert.deepEqual(await page.evaluate(() => (window as any).__engineRows.map(({ payload }: any) => payload.body)), ["Then run the tests."])
    assert.deepEqual(errors, [])
  })
}

// A daily probe on Linux, 25 Dec 2026: Send, then a click on another conversation at once. The message reached the
// agent and still stood in the box on the way back. Drawing the next conversation takes the shared draft before the
// active conversation changes; an answer in between was compared with the other conversation's draft.
for (const phase of ["before-admission", "admitted"]) {
  test(`a Send answered (${phase}) while another conversation is being drawn leaves its own box empty`, async t => {
    const { page, errors } = await mount(t, { boundSend: true, drawnNavigation: true, holdDraftClear: true })
    const show = async (id: string) => {
      await page.evaluate(id => (window as any).__navigatePrimary(id), id)
      await editorFor(page, id).waitFor()
    }
    await show("sibling")
    await editorFor(page, "sibling").fill("Unsent words of the other conversation")
    await show("coordinator")
    await editorFor(page, "coordinator").fill("Second message")
    await page.evaluate(phase => {
      const w = window as any
      w.__drawnBeforeClear = new Promise<void>(resolve => { w.__drawn = (id: string) => { if (id === "sibling") resolve() } })
      w.__beforeDraftClear = (at: string) => { if (at === phase) { w.__clearIsNext = true; return w.__drawnBeforeClear } }
    }, phase)
    await page.getByTestId("composer-coordinator").locator("button[type=submit]").click()
    await page.waitForFunction(() => (window as any).__clearIsNext)
    await show("sibling")
    await page.waitForFunction(() => (window as any).__finishBoundSend)
    assert.equal(await editorFor(page, "sibling").inputValue(), "Unsent words of the other conversation")
    await page.evaluate(() => (window as any).__finishBoundSend())
    // The sent words are not saved as unsent.
    await page.waitForFunction(() => (window as any).__readStoredDraft("coordinator").body === "")
    await show("coordinator")
    await painted(page)
    assert.equal(await editorFor(page, "coordinator").inputValue(), "")
    assert.equal(await page.evaluate(() => (window as any).__requests.filter(({ url, method }: any) =>
      url === "/api/codevalanche-desktop/agent/runs" && method === "POST").length), 1)
    assert.deepEqual(errors, [])
  })
}

// The same probe, the rarer case: the message left the box for the turn that was just ending, and the refusal came
// after the person had opened another conversation. The words were nowhere: not sent, not queued, not in the box.
test("a message the ending turn refuses after the person left waits in the box of its own conversation", async t => {
  const { page, errors } = await mount(t, { boundSend: true, streamAcrossNavigation: true })
  let refuse = () => {}, asked = () => {}
  const reached = new Promise<void>(resolve => { asked = resolve }), held = new Promise<void>(resolve => { refuse = resolve })
  t.after(() => refuse())
  await page.exposeFunction("__answerSteer", async (body: { messageId: string; message: string }) => {
    asked()
    await held
    const receipt = sol02Receipt("run-bound-send", body.messageId, body.message, {
      tenantId: "tenant-fixture", userId: "owner-fixture", workspaceId: "workspace-fixture", conversationId: "coordinator" })
    return { ok: false, receipt: { ...receipt, phase: "refused", native: null, refusal: "run_not_live", projection: "pending" } }
  })
  const send = page.getByTestId("composer-coordinator").locator("button[type=submit]")
  await editorFor(page, "coordinator").fill("First message")
  await send.click()
  await page.waitForFunction(() => (window as any).__finishBoundSend)
  await painted(page)
  await editorFor(page, "coordinator").fill("Words for the ending turn")
  await editorFor(page, "coordinator").press("Enter")
  await reached
  assert.equal(await editorFor(page, "coordinator").inputValue(), "", "the words left the box when they were sent")
  await page.evaluate(() => (window as any).__navigatePrimary("sibling"))
  await editorFor(page, "sibling").waitFor()
  await page.evaluate(() => (window as any).__finishBoundSend())
  refuse()
  await page.waitForFunction(() => (window as any).__readStoredDraft("coordinator")?.body === "Words for the ending turn")
  assert.equal(await editorFor(page, "sibling").inputValue(), "", "they do not land in the conversation on screen")
  await page.evaluate(() => (window as any).__navigatePrimary("coordinator"))
  await editorFor(page, "coordinator").waitFor()
  await painted(page)
  assert.equal(await editorFor(page, "coordinator").inputValue(), "Words for the ending turn")
  assert.deepEqual(errors, [])
})

// Windows probe, 25 Dec 2026 (point 7): the page died a moment after the last key. The project's file did not have the
// words yet, the session record did; the page that came back showed an empty box and saved it over them.
const TYPED_AT = "2026-12-25T19:33:53.700Z"
const recoveredSession = {
  project: { workspaceId: "workspace-fixture", workspaceRoot: "C:/isolated/fixture", label: "Fixture" }, conversationId: "coordinator",
  draft: { draftId: "draft_1", body: "Words typed just before", updatedAt: TYPED_AT, modelId: "", mode: "chat", attachmentIds: [], references: [] },
}
const inFile = (body: string, updatedAt: string) => ({ composerDrafts: { coordinator: { body, modelId: "", reasoningEffort: null, mode: "chat", references: [], workspaceRevision: "", updatedAt } }, draftRevision: "draft:1" })
for (const [name, projectFile, shown] of [
  ["the project's file has nothing: the session's words come back", { draftRevision: null }, "Words typed just before"],
  ["the project's file is one sentence behind: the session's words come back", inFile("Words typed", "2026-12-25T19:33:52.000Z"), "Words typed just before"],
  ["the project's file is newer: its words stay", inFile("Newer words", "2026-12-25T19:33:55.000Z"), "Newer words"],
  ["the box was emptied since (a send): nothing comes back", { draftRevision: `clear:${Date.parse(TYPED_AT) + 40}` }, ""],
] as const) test(`after the page died, ${name}`, async t => {
  const { page, errors } = await mount(t, { recoveredSession, projectFile })
  await page.waitForFunction(() => (window as any).__requests.some((row: any) => String(row.url).includes("workspace-fixture/studio-ui-state")))
  await painted(page)
  assert.equal(await editorFor(page, "coordinator").inputValue(), shown)
  if (shown === recoveredSession.draft.body) await page.waitForFunction(() => (window as any).__requests.some((row: any) => String(row.path ?? row.url).includes("studio-ui-state") && row.method === "PATCH" && row.body?.composerDraft?.body))
  const saved = await page.evaluate(() => (window as any).__requests.filter((row: any) => String(row.path ?? row.url).includes("studio-ui-state") && row.method === "PATCH").at(-1)?.body?.composerDraft?.body)
  if (shown === recoveredSession.draft.body) assert.equal(saved, shown, "and they are saved in the project's file")
  assert.deepEqual(errors, [])
})

// The page can also die after the queue took the message and before the emptied box is saved: the project's file and the
// session record still hold the words, and they came back into the box while their message waited its turn.
const waitingRow = (createdAt: string) => ({
  rowId: "row_waiting", idempotencyKey: "enqueue:waiting", enqueuedAt: createdAt, revision: 1,
  snapshotSha256: "a".repeat(64), actor: "owner-fixture", createdAt, updatedAt: createdAt,
  payload: { id: "prompt_waiting", conversationId: "coordinator", body: "Words typed just before", createdAt, workspaceRevision: "rev-1", modelId: "claude-fixture", mode: "write", attachments: [], references: [] },
})
for (const [name, projectFile, sentAt, shown] of [
  ["the project's file", inFile("Words typed just before", TYPED_AT), "2026-12-25T19:33:54.000Z", ""],
  ["the session record", { draftRevision: null }, "2026-12-25T19:33:54.000Z", ""],
  ["the project's file, typed again after an older message with the same words", inFile("Words typed just before", TYPED_AT), "2026-12-25T19:30:00.000Z", "Words typed just before"],
] as const) test(`after the page died, a message the queue holds is not also in the box: ${name}`, async t => {
  const { page, errors } = await mount(t, { recoveredSession, projectFile, queuedRows: [waitingRow(sentAt)] })
  await page.waitForFunction(() => (window as any).__requests.some((row: any) => String(row.url).includes("workspace-fixture/studio-ui-state")))
  await page.getByText("Words typed just before").first().waitFor()
  await painted(page)
  assert.equal(await editorFor(page, "coordinator").inputValue(), shown)
  assert.deepEqual(errors, [])
})
