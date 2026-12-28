import '../_helpers/codevalancheTestSandboxIsolate.mts';
import test from 'node:test';
// Historical expected-correct oracle rebased to this isolated worktree; no pinned old-source loader.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
registerHooks({ resolve(specifier, context, nextResolve) {
  let base;
  if (specifier.startsWith('@/')) base = pathToFileURL(path.join(ROOT, specifier.slice(2)));
  else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !path.extname(specifier) && !context.parentURL.includes('/node_modules/')) base = new URL(specifier, context.parentURL);
  if (base) for (const suffix of ['', '.ts', '.tsx', '/index.ts']) {
    const url = new URL(base.href + suffix);
    try { if (fs.statSync(url).isFile()) return nextResolve(url.href, context); } catch {}
  }
  return nextResolve(specifier, context);
}});
const imp = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const { createStudioActiveRunRegistry } = await imp('app/studio/_components/containers/useStudioRunController.ts');
const { createAgentChatAdmissionCancelLatch } = await imp('app/studio/_components/containers/agentChatRunReceipts.ts');
const { createAgentChatStopRunActions } = await imp('app/studio/_components/containers/agentChatStopRunActions.ts');
const { createInitialStudioState, studioReducer } = await imp('app/studio/_state/studioReducer.ts');
const { reportAgentChatRunOutcome } = await imp('app/studio/_components/containers/agentChatRunReceipts.ts');
const { createEmptyCodevalancheChatKernelState } = await imp('lib/agent/codevalancheAgentRunStateHelpers.ts');
const { windowRunState } = await imp('tests/_helpers/windowRunStates.ts');
const { resolveAgentChatRunActivity } = await imp('app/studio/_components/containers/agentChatRunActivity.ts');


const {createAgentChatSubmitEntryActions}=await imp('app/studio/_components/containers/agentChatSubmitEntryActions.ts');
const {createAgentChatSubmitAdmissionActions}=await imp('app/studio/_components/containers/agentChatSubmitAdmissionActions.ts');
const {createAgentChatDesktopProtocolDraftActions}=await imp('app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts');
const {createAgentChatRunPresentationScope}=await imp('app/studio/_components/containers/agentChatRunPresentationScope.ts');
const {canSubmitCodevalancheStudioComposerPrompt}=await imp('app/studio/_components/codevalancheStudioComposerSubmitGate.ts');
const {isAgentChatSubmissionPresentationVisible}=await imp('app/studio/_components/containers/agentChatDraftConversationMaterialization.ts');
const {createAgentChatFailedSendRetryMarkers}=await imp('app/studio/_components/containers/agentChatFailedSendRetryMarker.ts');


function deferred() { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; }

async function actualClientsScenario({ delaySuccessorProjection = true, replace = true, goalScoped = false } = {}) {
  const context = { workspaceId: 'ws', conversationId: 'conversation', conversationKey: 'ws:conversation', selectedPath: null, projectContext: null };
  const registry = createStudioActiveRunRegistry(), latch = createAgentChatAdmissionCancelLatch();
  const fixtures = new Map(), streamStarted = new Map([['run-one', deferred()], ['run-two', deferred()]]), streams = new Map();
  const secondProjection = deferred(), cancelHttp = deferred(), cancelledRequest = deferred(), delayedProjection = deferred();
  let ui = createInitialStudioState({ previewSession: null }), shown = null, starts = 0;
  const errors = [], toasts = [], cancellationTargets = [], projections = [];
  const dispatch = (_key, action) => { ui = studioReducer(ui, action); };
  const tool = { toolCallId: 'tool-synthetic', capabilityId: 'external_agent.run', providerId: 'external-agent' };
  const add = (id, kind, payload) => { const f = fixtures.get(id); f.events.push({ v: 1, runId: id, seq: f.events.length + 1, ts: '2026-10-15T05:00:00.000Z', payloadV: 1, kind, payload }); f.state = windowRunState(f.events); return f.events.at(-1); };
  const initialize = id => {
    fixtures.set(id, { state: createEmptyCodevalancheChatKernelState(), events: [], serverRunning: false });
    add(id, 'run.started', { actor: { id: 'synthetic', kind: 'local_user' }, workspace: { id: 'ws', conversationId: 'conversation', rootRef: 'local:C:/synthetic' }, engine: { selectedModelId: 'codex:gpt-test' }, permissionMode: 'ask', permissionSnapshot: [] });
  };
  const responseBody = (id, afterSeq = 0) => { const f = fixtures.get(id); return { requestId: 'synthetic', ok: true, runId: id, state: f.state, headSeq: f.events.length, events: f.events.filter(e => e.seq > afterSeq) }; };
  const frame = (kind, data) => new TextEncoder().encode('event: ' + kind + '\ndata: ' + JSON.stringify(data) + '\n\n');
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const pathname = new URL(String(url), 'http://synthetic').pathname;
    if (pathname === '/api/codevalanche-desktop/agent/runs') {
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.ok(body.admissionKey);
      assert.equal(body.workspace.conversationId, context.conversationId);
      const id = ++starts === 1 ? 'run-one' : 'run-two';
      initialize(id);
      const receipt = {
        ok: true, requestId: 'synthetic', runId: id, incidentId: body.incidentId,
        state: fixtures.get(id).state, stateSeq: 1, decisionVersion: 1,
        receipt: { received: true, runId: id, admissionKey: body.admissionKey,
          workspaceId: body.workspace.id, conversationId: body.workspace.conversationId },
      };
      add(id, 'tool.requested', { ...tool, cancelPolicy: 'boundary_only', input: { prompt: body.acceptedPrompt, workspaceRoot: 'C:/synthetic' } });
      add(id, 'tool.started', { ...tool, startedAt: '2026-10-15T05:00:00.000Z' });
      const fixture = fixtures.get(id);
      fixture.serverRunning = true;
      return new Response(new ReadableStream({ start(controller) {
        streams.set(id, controller);
        init.signal?.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
        controller.enqueue(frame('send_receipt', receipt));
        for (const event of fixture.events) controller.enqueue(frame('agent_event', event));
        controller.enqueue(frame('run_decisions', { runId: id, stateSeq: fixture.events.length, decisions: {
          status: 'running', cancelRequested: false, pendingApprovalIds: [], requestedApprovalToolIds: [],
          planId: null, runningExternalToolCallId: tool.toolCallId, activeTool: null, question: null,
        } }));
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (pathname.includes('/prompt-queue')) return Response.json({ ok: true, snapshot: { queueGeneration: 'generation', sequence: 1, dispatchPaused: true, rows: [] } });
    const id = pathname.includes('/run-one/') ? 'run-one' : 'run-two';
    if (pathname.endsWith('/cancel')) { cancellationTargets.push(id); cancelledRequest.resolve(); return cancelHttp.promise; }
    if (pathname.endsWith('/events')) {
      const cursor = new URL(String(url), 'http://synthetic').searchParams.get('afterSeq');
      const captured = responseBody(id, Number(cursor ?? 0));
      return Response.json(captured);
    }
    throw new Error(`unexpected synthetic URL ${url}`);
  };

  const uiChecks=[], submissionOutcomes=[], lifecyclePromises=[];
  const selectedModel={id:'codex:gpt-test',label:'Synthetic runnable model',isAvailable:true,modelChoice:{driverId:'codex',connectionId:'synthetic-connection',modelId:'gpt-test',harnessId:'codex'}};
  const permission={contractId:'codex',value:':workspace',native:{permissions:':workspace'}};
  const ticket={workspaceId:'ws',conversationKey:context.conversationKey,modelAuthorityIdentity:'synthetic-authority',modelAuthorityEpoch:'epoch'};
  const isSubmittingRef={current:new Map()}, activeConversationKeyRef={current:context.conversationKey};
  const admissionCancelLatchRef={current:latch}, directRunServerRunIdsRef={current:new Map()};
  const authorityRef={current:ticket};let presentation=null, stopPending=false;
  const errorsPort=e=>{if(e)errors.push(e);};
  const createRunPresentationScope=runContext=>createAgentChatRunPresentationScope({runContext,isRunContextRendered:r=>r.conversationKey===activeConversationKeyRef.current,setError:errorsPort,setToast:t=>toasts.push(t)});
  const beginModelAuthorityContinuation=()=>({controller:new AbortController(),finish(){}});
  const workspace={id:'ws',name:'Synthetic',rootDir:'C:/synthetic'};
  ui={...ui,chat:{...ui.chat,chatModelOptions:[selectedModel],selectedChatModelId:selectedModel.id,chatModelsStatus:'live',attachmentBatchId:'synthetic-batch',composerReferences:[],pendingChatAttachments:[]}};
  const draftActions=createAgentChatDesktopProtocolDraftActions({
    input:{selectedWorkspace:workspace},directRunServerRunIdsRef,getActiveRunContext:()=>context,createRunPresentationScope,
    captureComposerDraftHydrationState:()=>({isContentCurrent:()=>true}),
    clearDesktopAgentProjectionForNewRun:()=>{shown=null;projections.push({runId:null,status:null});},
    isRunModelAuthorityCurrent:()=>true,beginModelAuthorityContinuation,resolveRunnableActiveGoalForRun:()=>null,
    notifyCodevalancheDesktopRunCompleted:async()=>{},notifyCodevalancheDesktopRunFailed:async()=>{},
    activeStudioRunRegistry:registry,getConversationChatState:()=>ui.chat,dispatchChatActionForConversation:dispatch,
    clearSubmittedComposerDraft:()=>dispatch(context.conversationKey,{type:'chat/setPrompt',prompt:''}),
    setDesktopAgentProjectionForConversation:(_key,p)=>{
      const publish = () => {
        shown=p;
        projections.push({runId:p?.runId??null,status:p?.status??null});
        if(p?.runId==='run-two')secondProjection.resolve();
      };
      // The current Send binds its stream in the admission response. Hold only the
      // rendering of R2, so the real registry owns it before R1's receipt returns.
      if (p?.runId === 'run-two' && delaySuccessorProjection) void delayedProjection.promise.then(publish);
      else publish();
      if (streams.has(p?.runId)) streamStarted.get(p.runId).resolve();
    },
    setLiveContextOccupancyForConversation(){},refreshDesktopAgentRunHistory(){},
    abortAgentRunIfContextStale:()=>false,throwIfAgentRunContextStale(){},isAgentRunContextCurrent:()=>true,isAbortError:e=>e?.name==='AbortError',handleStreamEvent(){},
    latestModelAuthorityIdentityRef:{current:'synthetic-authority'},modelAuthorityIdentity:'synthetic-authority',clearSubmittedLocalChatAttachments(){},
    removeTransientLocalChatEntries:(key,entryIds)=>dispatch(key,{type:'chat/removeLocalEntries',entryIds}),restoreSubmittedDraftToComposer(){},
    persistLocalChatEntriesAndReplaceRegeneratedTurn:async()=>true,requestSettledRunRefresh(){},
    reportRunOutcome:(_context,completed)=>reportAgentChatRunOutcome({runContext:context,completed,dispatchChatActionForConversation:dispatch}),
    markQueuedClaimStarted:async()=>false,admissionCancelLatchRef,postGoalActionForConversation:async()=>{},refreshActiveGoalEvidence:async()=>{},
  });
  const admission=createAgentChatSubmitAdmissionActions({
    input:{selectedWorkspace:workspace,conversationId:'conversation',setError:errorsPort},router:{push(){},refresh(){}},isSubmittingRef,admissionCancelLatchRef,
    setSubmissionPresentation:next=>{presentation=typeof next==='function'?next(presentation):next;},
    materializingDraftsRef:{current:{}},activeStudioRunRegistry:registry,adoptActiveRunContext(){},getActiveRunContext:()=>context,activeConversationKeyRef,
    dispatchChatActionForConversation:dispatch,getConversationChatState:()=>ui.chat,latestModelAuthorityIdentityRef:{current:'synthetic-authority'},latestModelAuthoritySurfaceRef:authorityRef,
    captureCurrentModelAuthorityTicket:()=>ticket,isModelAuthorityTicketCurrent:()=>true,isRunModelAuthorityCurrent:()=>true,
    runWithCurrentModelAuthority:(_ticket,fn)=>({started:true,value:fn()}),beginModelAuthorityContinuation,patchActiveComposerDraft(){},createRunPresentationScope,
    materializeDraftConversationForSubmit:async draft=>({draft,runContext:context}),restoreSubmittedDraftToComposer(){},
    runCodevalancheDesktopAgentProtocolDraft:(...args)=>{const promise=draftActions.runCodevalancheDesktopAgentProtocolDraft(...args);lifecyclePromises.push(promise);return promise;},
  });
  const originalDesktop=globalThis.codevalancheDesktop;globalThis.codevalancheDesktop={enabled:true,source:'local-sidecar'};
  const submitViaActualUI=async label=>{
    dispatch(context.conversationKey,{type:'chat/setPrompt',prompt:'Prompt '+label});
    const activity=resolveAgentChatRunActivity({optimisticLocal:ui.chat.isRunningAgent,inFlightRequest:registry.isActive(context.conversationKey),desktopProjection:shown});
    const submitting=isAgentChatSubmissionPresentationVisible(presentation,context.conversationKey);
    const initialPending=latch.hasPendingInitialStart(context.conversationKey)||registry.isActive(context.conversationKey);
    const gate=canSubmitCodevalancheStudioComposerPrompt({promptText:ui.chat.agentPrompt,readOnlyReason:null,hasWorkspace:true,hasRunnableModel:true,nativePermissionReady:true,isSubmittingPrompt:submitting,isRunningAgent:activity.isRunning,hasUploadingAttachments:false,hasReadyAttachment:false,blockingNotice:null});
    uiChecks.push({label,stopPending,gate,initialPending,submissionLocked:isSubmittingRef.current.has(context.conversationKey),submissionPresentationVisible:submitting,effectiveActivity:activity});
    assert.equal(gate,true);assert.equal(initialPending,false);assert.equal(isSubmittingRef.current.has(context.conversationKey),false);
    if(label==='run-two')assert.equal(stopPending,true);
    const entry=createAgentChatSubmitEntryActions({
      input:{conversationId:'conversation',setError:errorsPort},selectedHarnessId:'codex',nativePermission:permission,permissionDiscovery:{isPolicyCurrent:()=>true},
      captureCurrentModelAuthorityTicket:()=>ticket,isModelAuthorityTicketCurrent:()=>true,materializingDraftsRef:{current:{get:()=>null}},activeConversationKey:context.conversationKey,
      chatInputRef:{current:{value:ui.chat.agentPrompt}},chat:ui.chat,isSubmittingRef,queueHandOverTokensRef:{current:new Set()},annotationChips:{chips:[]},
      agentChatRunActivity:activity,dispatch:action=>dispatch(context.conversationKey,action),patchActiveComposerDraft(){},pendingSteerAttemptRef:{current:new Map()},
      steerRunningAgent:async()=>{throw Error('Unexpected steer');},setStudioFeedbackToast:t=>toasts.push(t),followUpCapability:{effectiveBehavior:'queue',steerSupported:true},
      activeStudioRunRegistry:registry,desktopAgentProjection:shown,readQueuedPrompts:()=>ui.chat.queuedPrompts,queueHandOverChainRef:{current:new Map()},failedSendRetryMarkersRef:{current:createAgentChatFailedSendRetryMarkers()},
      resolveChatModelSelectionForSubmit:()=>({chat:ui.chat,selectedChatModel:selectedModel,selectedModelChoice:selectedModel.modelChoice,selectedChatModelIntelligence:'medium'}),
      getActiveComposerDraftWorkspaceRevision:()=> 'synthetic-revision',composerDraftRef:{current:null},
      queueFollowUpPrompt:async()=>{throw Error('Unexpected queue');},queueFollowUpForMaterializingConversation:async()=>{throw Error('Unexpected materialization');},
      primeSubmittedTurnAutoFollow(){},submitDraftAfterPermission:admission.submitDraftAfterPermission,cancelSubmittedTurnAutoFollow(){},
    });
    const outcome=await entry.handleRunAgentLoop({preventDefault(){}},null);submissionOutcomes.push({label,outcome});assert.equal(outcome,'accepted');
    return{outcome,lifecycle:lifecyclePromises.at(-1)};
  };

  try {
    const first = await submitViaActualUI('run-one');
    await streamStarted.get('run-one').promise;
    stopPending=true;
    const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 };
    const stop = createAgentChatStopRunActions({ captureGoalScope: () => scope, isGoalScopeCurrent: captured => { assert.equal(captured, scope); return true; }, getActiveRunContext: () => context, input: { setError: e => { if (e) errors.push(e); } }, activeStudioRunRegistry: registry, activeConversationKey: context.conversationKey, desktopAgentProjection: shown,
      readDesktopAgentProjection: () => shown, setDesktopAgentProjection: p => { shown = p; }, dispatchChatActionForConversation: dispatch, router: { refresh() {} }, admissionCancelLatchRef: { current: latch } }).handleStopAgentRun(goalScoped ? { scope, desktopRunId: 'run-one' } : undefined);
    void stop.then(()=>{stopPending=false;});
    await cancelledRequest.promise;
    const firstController = streams.get('run-one');
    for (const event of [add('run-one', 'run.cancel.requested', { reason: 'user' }), add('run-one', 'tool.failed', { ...tool, error: { code: 'synthetic_cancelled', message: 'Synthetic Stop' } }), add('run-one', 'run.cancelled', { reason: 'user' })]) firstController.enqueue(frame('agent_event', event));
    fixtures.get('run-one').serverRunning = false;
    firstController.enqueue(frame('final_response', responseBody('run-one'))); firstController.close();
    await first.lifecycle;
    assert.equal(starts, 1);
    assert.equal(registry.isActive(context.conversationKey), false);
    if (!replace) {
      cancelHttp.resolve(Response.json({ requestId: 'synthetic-cancel', ok: true, runId: 'run-one', state: fixtures.get('run-one').state }));
      await stop;
      return { replace, goalScoped, uiChecks, submissionOutcomes, cancellationTargets, firstServerStopped: !fixtures.get('run-one').serverRunning,
        registryActive: registry.isActive(context.conversationKey), finalProjection: shown ? { runId: shown.runId, status: shown.status } : null,
        effectiveActivity: resolveAgentChatRunActivity({ optimisticLocal: ui.chat.isRunningAgent, inFlightRequest: registry.isActive(context.conversationKey), desktopProjection: shown }), errors };
    }
    const second = await submitViaActualUI('run-two');
    await streamStarted.get('run-two').promise;
    if (!delaySuccessorProjection) await secondProjection.promise;
    assert.equal(shown?.runId === 'run-two', !delaySuccessorProjection);
    const successorController = registry.getController(context.conversationKey);
    assert.equal(registry.getServerRunId(context.conversationKey), 'run-two');
    cancelHttp.resolve(Response.json({ requestId: 'synthetic-cancel', ok: true, runId: 'run-one', state: fixtures.get('run-one').state }));
    await stop;
    // Settle the late Stop's own microtasks, without waiting for a correct R2
    // to end. Waiting for R2 here would hang after the production bug is fixed.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts, 2);
    assert.equal(shown?.runId === 'run-two', !delaySuccessorProjection);
    const observed = { replace, goalScoped, uiChecks, submissionOutcomes, delaySuccessorProjection,
      successorServerStillRunning: fixtures.get('run-two').serverRunning,
      successorControllerAborted: successorController.signal.aborted, abortReason: successorController.signal.reason ?? null,
      finalProjection: shown ? { runId: shown.runId, status: shown.status } : null,
      registryActive: registry.isActive(context.conversationKey), optimisticRunning: ui.chat.isRunningAgent,
      effectiveActivity: resolveAgentChatRunActivity({ optimisticLocal: ui.chat.isRunningAgent, inFlightRequest: registry.isActive(context.conversationKey), desktopProjection: shown }),
      falseStoppedSuccessorRow: ui.chat.localEntries.some(e => e.id === 'desktop-stopped-assistant-run-two'), cancellationTargets: [...cancellationTargets], errors: [...errors], projections: [...projections] };
    // Audit-fixture teardown ONLY, after recording the state under test:
    // let a still-live correct R2 settle on a synthetic terminal stream. No
    // actual cancellation request/process is sent or represented task run.
    delayedProjection.resolve();
    if (!successorController.signal.aborted) {
      const secondController = streams.get('run-two');
      for (const event of [add('run-two', 'run.cancel.requested', { reason: 'synthetic_fixture_teardown' }), add('run-two', 'tool.failed', { ...tool, error: { code: 'synthetic_fixture_teardown', message: 'Synthetic fixture teardown only' } }), add('run-two', 'run.cancelled', { reason: 'synthetic_fixture_teardown' })]) secondController.enqueue(frame('agent_event', event));
      fixtures.get('run-two').serverRunning = false;
      secondController.enqueue(frame('final_response', responseBody('run-two'))); secondController.close();
    }
    await second.lifecycle;
    return observed;
  } finally { globalThis.fetch = oldFetch;if(originalDesktop===undefined)delete globalThis.codevalancheDesktop;else globalThis.codevalancheDesktop=originalDesktop; }
}

const observations = {};

test('healthy normal Stop stops its own run and leaves the conversation idle', { timeout: 5000 }, async () => {
  const result = await actualClientsScenario({ replace: false });
  observations.normalStop = result;
  assert.deepEqual(result.cancellationTargets, ['run-one']);
  assert.equal(result.firstServerStopped, true);
  assert.equal(result.registryActive, false);
  assert.equal(result.finalProjection?.status, 'cancelled');
  assert.equal(result.effectiveActivity.isRunning, false);
  assert.deepEqual(result.errors, []);
});

test('healthy goal-scoped stale Stop preserves an already admitted successor', { timeout: 5000 }, async () => {
  const result = await actualClientsScenario({ goalScoped: true });
  observations.goalScopedControl = result;
  assert.equal(result.successorControllerAborted, false);
  assert.equal(result.effectiveActivity.isRunning, true);
  assert.equal(result.registryActive, true);
  assert.equal(result.falseStoppedSuccessorRow, false);
  assert.deepEqual(result.cancellationTargets, ['run-one']);
});

test('late ordinary Stop R1 must not abort R2 and R2 must stay effectively running', { timeout: 5000 }, async () => {
  const result = await actualClientsScenario();
  observations.lateStopRegression = result;
  // Expected-correct assertions: these should turn green after a real fix.
  // There are no assertions requiring the old defect's output in this test.
  assert.equal(result.successorControllerAborted, false, 'A completed Stop for R1 must not abort the new R2 controller');
  assert.equal(result.effectiveActivity.isRunning, true, 'R2 must remain effectively running after the late R1 Stop response');
  assert.equal(result.registryActive, true, 'R2 must retain its live controller ownership');
  assert.equal(result.falseStoppedSuccessorRow, false, 'An R1 Stop must not create a stopped transcript row for R2');
  assert.deepEqual(result.cancellationTargets, ['run-one']);
});

test('late ordinary Stop never aborts R2 whose first projection has already arrived', { timeout: 5000 }, async () => {
  const result = await actualClientsScenario({ delaySuccessorProjection: false });
  assert.equal(result.successorControllerAborted, false);
  assert.equal(result.effectiveActivity.isRunning, true);
  assert.equal(result.registryActive, true);
  assert.equal(result.falseStoppedSuccessorRow, false);
  assert.deepEqual(result.cancellationTargets, ['run-one']);
});
