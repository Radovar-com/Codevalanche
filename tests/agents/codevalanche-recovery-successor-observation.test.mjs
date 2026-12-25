import test from 'node:test';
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
const { createAgentChatDesktopRunControlActions } = await imp('app/studio/_components/containers/agentChatDesktopRunControlActions.ts');
const { resolveAgentChatRunActivity, shouldAgentChatObserveDesktopRun } = await imp('app/studio/_components/containers/agentChatRunActivity.ts');
const { createAgentChatRunHandoffOwner } = await imp('app/studio/_components/containers/agentChatRunHandoff.ts');
const { createAgentChatStopRunActions } = await imp('app/studio/_components/containers/agentChatStopRunActions.ts');
const { createAgentChatAdmissionCancelLatch } = await imp('app/studio/_components/containers/agentChatRunReceipts.ts');
const { selectAgentChatOpenRunToHydrate, selectAgentChatUnobservedTerminalRunToHydrate } = await imp('app/studio/_components/containers/agentChatInterruptedRunHydration.ts');
const { writeStoredDesktopAgentRunId } = await imp('app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts');
const { createEmptyCodevalancheAgentRunState, reduceCodevalancheAgentRunState } = await imp('lib/agent/codevalancheAgentRunStateReducer.ts');

function nextRun() {
  const runId = 'run-new';
  const tool = { toolCallId: 'tool-new', capabilityId: 'external_agent.run', providerId: 'external-agent' };
  const events = [
    { kind: 'run.started', payload: { actor: { id: 'synthetic', kind: 'local_user' }, workspace: { id: 'ws', conversationId: 'conv', rootRef: 'local:C:/synthetic' }, engine: { selectedModelId: 'codex:gpt-test' }, permissionMode: 'ask', permissionSnapshot: [] } },
    { kind: 'tool.requested', payload: { ...tool, cancelPolicy: 'boundary_only', input: { prompt: 'Continue', workspaceRoot: 'C:/synthetic' } } },
    { kind: 'tool.started', payload: { ...tool, startedAt: '2026-10-15T05:00:00.000Z' } },
  ].map((event, index) => ({ ...event, v: 1, runId, seq: index + 1, payloadV: 1, ts: '2026-10-15T05:00:00.000Z' }));
  return { events, state: events.reduce(reduceCodevalancheAgentRunState, createEmptyCodevalancheAgentRunState()) };
}
async function scenario(readFails, takeoverStage = null, hasServerId = true, originalControllerState = 'absent', pressStop = false) {
  const fixture = nextRun();
  // The mounted chat owns this and hides the old run's projection while a successor is pending.
  const handoff = createAgentChatRunHandoffOwner().forScope('ws:conv');
  const calls = [], projections = [], errors = [], refreshes = [];
  const old = { runId: 'run-old', status: 'interrupted', recovery: { choices: ['continue', 'verify', 'repeat', 'stop'] } };
  let shown = old;
  const {createStudioActiveRunRegistry} = await imp('app/studio/_components/containers/useStudioRunController.ts');
  const registry = createStudioActiveRunRegistry();
  const context={workspaceId:'ws',conversationId:'conv',conversationKey:'ws:conv'};
  const originalController=originalControllerState==='absent'?null:new AbortController();
  if(originalController)registry.register(context,{kind:'exclusive',controller:originalController,serverRunId:'run-old'});
  const newerController=new AbortController();
  function admitNewer(){
    if(originalController)registry.unregister(context,originalController);
    assert.equal(registry.register(context,{kind:'exclusive',controller:newerController,...(hasServerId?{serverRunId:'run-newer'}:{})}),true,'normal registry admits a newer run before the older HTTP reply');
    shown=hasServerId?{runId:'run-newer',status:'running_external_agent'}:null;
    if(hasServerId)writeStoredDesktopAgentRunId('ws','conv','C:/synthetic','run-newer','synthetic-identity');
  }
  const previousWindow=globalThis.window, items=new Map();
  globalThis.window={addEventListener(){},removeEventListener(){},dispatchEvent(){},localStorage:{getItem:key=>items.get(key)??null,setItem:(key,value)=>items.set(key,value),removeItem:key=>items.delete(key)}};
  writeStoredDesktopAgentRunId('ws','conv','C:/synthetic','run-old','synthetic-identity');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).endsWith('/run-old/recover')) {
      // R2 may have completed server-side while its accepted response was delayed;
      // a normal new Send R3 has now acquired the local controller in the same conversation.
      if(takeoverStage==='before-handoff')admitNewer();
      else if(originalControllerState==='retired')registry.unregister(context,originalController);
      return Response.json({ requestId:'recover',ok:true,runId:'run-old',nextRunId:'run-new' });
    }
    if (/\/runs\/[^/]+\/cancel$/.test(String(url))) return Response.json({ ok: true, state: { status: 'cancel_requested' } });
    if(String(url).endsWith('/run-new/events')&&takeoverStage==='during-read')admitNewer();
    if (String(url).endsWith('/run-new/events')) return readFails
      ? Response.json({ requestId: 'events', ok: false, error: 'synthetic_service_temporarily_unavailable' }, { status: 503 })
      : Response.json({ requestId: 'events', ok: true, runId: 'run-new', ...fixture });
    throw new Error(`unexpected synthetic URL ${url}`);
  };
  try {
    const actions = createAgentChatDesktopRunControlActions({
      input: { selectedWorkspace: { id: 'ws', name: 'Synthetic', rootDir: 'C:/synthetic' }, conversationId: 'conv', setError: e => errors.push(e) },
      activeConversationKey: 'ws:conv', desktopAgentProjection: old, activeStudioRunRegistry: registry, handoff, readDesktopAgentProjection: () => shown,
      captureModelAuthorityTicket: () => ({ modelAuthorityIdentity: 'synthetic-identity' }), isModelAuthorityTicketCurrent: () => true,
      setDesktopAgentProjection: p => { projections.push(p); shown = p; }, requestSettledRunRefresh: id => refreshes.push(id), refreshDesktopAgentRunHistory() {},
      dispatch() {}, desktopAgentRunPollReadRef: { current: null }, getConversationChatState: () => ({ localEntries: [] }), chat: { selectedChatModelId: 'codex:gpt-test' }, dispatchChatActionForConversation() {}, reportRunOutcome() {}, getActiveRunContext: () => ({ conversationKey: 'ws:conv' }),
    });
    await actions.handleRecoverDesktopAgentRun('continue');
    const {readStoredDesktopAgentRunId}=await imp('app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts');
    const storedRun=readStoredDesktopAgentRunId('ws','conv','C:/synthetic','synthetic-identity');
    const history = [{ runId: 'run-new', workspaceId: 'ws', conversationId: 'conv', status: 'running_external_agent', startedAt: fixture.events[0].ts }];
    const pending = handoff.read();
    const activity = resolveAgentChatRunActivity({ optimisticLocal: false, inFlightRequest: false, desktopProjection: pending ? null : shown });
    const observedRunId = pending?.needsObservation ? pending.runId : shown?.runId ?? '';
    const observes = shouldAgentChatObserveDesktopRun({ runId: observedRunId, pendingObservation: Boolean(pending?.needsObservation), pendingHandoff: Boolean(pending), isRunning: activity.isRunning, projection: shown, ownedRunId: registry.getServerRunId('ws:conv'), opening: false });
    if (pressStop) {
      const scope = { workspaceId: 'ws', conversationId: 'conv', visitGeneration: 1 };
      await createAgentChatStopRunActions({
        captureGoalScope: () => scope, isGoalScopeCurrent: () => true, getActiveRunContext: () => context, input: { setError: e => errors.push(e) },
        activeStudioRunRegistry: registry, activeConversationKey: 'ws:conv', desktopAgentProjection: pending ? null : shown, runningWorkReceipt: null,
        readDesktopAgentProjection: () => shown, setDesktopAgentProjection: p => { shown = p; }, dispatchChatActionForConversation() {}, router: { refresh() {} },
        admissionCancelLatchRef: { current: createAgentChatAdmissionCancelLatch() }, readPendingHandoffRunId: () => handoff.read()?.runId ?? null,
      }).handleStopAgentRun();
    }
    return { storedRun, pending, observes, observedRunId, readFails, serverStartedRun: 'run-new', shownRun: shown?.runId ?? null, shownStatus: shown?.status ?? null, activity, projectionWrites: projections.length, errors, refreshes, calls,
      interruptedFallback: selectAgentChatOpenRunToHydrate({ conversationId: 'conv', projection: shown, runHistory: history, isAlreadyAttempted: () => false }),
      terminalFallback: selectAgentChatUnobservedTerminalRunToHydrate({ workspaceId: 'ws', conversationId: 'conv', projection: shown, runHistory: history, entries: [{ id: 'message:desktop-run-user:run-new', kind: 'user', relatedId: 'run-new' }], lifecycleOwnsRun: false, isAlreadyAttempted: () => false }) };
  } finally { globalThis.fetch = previousFetch;if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow; }
}

test('accepted successor survives the first transient projection failure and remains observable and stoppable',async()=>{
  const result=await scenario(true,null,true,'absent',true);
  // The view no longer invents a running projection for a run it could not read:
  // the admitted successor stays pending, and the ordinary poll reads it next.
  assert.deepEqual(result.pending,{runId:'run-new',needsObservation:true});
  assert.equal(result.projectionWrites,0,'a failed read publishes no invented state');
  assert.equal(result.storedRun,'run-new');
  assert.equal(result.observes,true);assert.equal(result.observedRunId,'run-new','the poll follows the successor, not the interrupted run');
  assert.deepEqual(result.calls.filter(url=>url.endsWith('/cancel')),['/api/codevalanche-desktop/agent/runs/run-new/cancel'],'Stop reaches the successor and only it');
  assert.ok(result.errors.length>0,'a reconnecting read failure is visible');
  assert.equal(result.calls.filter(url=>url.endsWith('/recover')).length,1,'accepted Continue is never replayed');
});
test('healthy first successor read attaches without repeating recovery',async()=>{
  const result=await scenario(false);
  assert.equal(result.shownRun,'run-new');assert.equal(result.storedRun,'run-new');assert.equal(result.activity.isRunning,true);
  assert.equal(result.pending,null,'a successor that was read is no longer pending');assert.equal(result.observes,true);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.calls.filter(url=>url.endsWith('/recover')).length,1);
});
for(const takeoverStage of ['before-handoff','during-read'])for(const hasServerId of [true,false])for(const readFails of [true,false])test(`Sol18 recovery publication keeps newer owner at ${takeoverStage}, serverId=${hasServerId}, read=${readFails?'503':'200'}`,async()=>{
  const result=await scenario(readFails,takeoverStage,hasServerId);
  assert.equal(result.shownRun,hasServerId?'run-newer':null,'late accepted recovery must not replace a newer admitted run on transient read failure');
  assert.deepEqual(result.errors,[],'an older recovery read cannot publish feedback over the newer owner');
  assert.deepEqual(result.refreshes,[],'an older recovery cannot refresh the current transcript after ownership changed');
  if(takeoverStage==='before-handoff') {
    assert.equal(result.projectionWrites,0,'initial successor publication is fenced before its first GET');
    assert.equal(result.calls.some(url=>url.endsWith('/run-new/events')),false,'a retired recovery does not start a successor read');
    assert.equal(result.storedRun,hasServerId?'run-newer':'run-old','a stale accepted result cannot overwrite the admission breadcrumb');
  } else if(hasServerId)assert.equal(result.storedRun,'run-newer');
});


for(const originalControllerState of ['present','retired'])test(`healthy recovery preserves its accepted successor with origin controller ${originalControllerState}`,async()=>{
  const result=await scenario(false,null,true,originalControllerState);
  assert.equal(result.shownRun,'run-new');assert.equal(result.storedRun,'run-new');
  assert.deepEqual(result.errors,[]);assert.equal(result.calls.filter(url=>url.endsWith('/recover')).length,1);
});