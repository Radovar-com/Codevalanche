import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks, createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const require = createRequire(path.join(ROOT, 'package.json'));
const ts = require('typescript');
registerHooks({ resolve(specifier, context, nextResolve) {
  let base;
  if (specifier.startsWith('@/')) base = path.join(ROOT, specifier.slice(2));
  else if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && !path.extname(specifier)) {
    const parent = new URL(context.parentURL);
    if (!parent.pathname.includes('/node_modules/')) base = new URL(specifier, parent);
  }
  if (base) {
    const p = base instanceof URL ? base : pathToFileURL(base);
    for (const suffix of ['', '.ts', '.tsx', '/index.ts']) {
      const url = new URL(p.href + suffix);
      try { if (fs.statSync(url).isFile()) return nextResolve(url.href, context); } catch {}
    }
  }
  return nextResolve(specifier, context);
}});
const imp = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const proofClient = await imp('app/studio/_components/codevalancheVisualProofClient.ts');
const proofPolicy = await imp('lib/codevalanche/workspace/workspaceVisualProofPolicy.ts');
const activity = await imp('app/studio/_components/containers/agentChatRunActivity.ts');
const live = await imp('app/studio/_components/containers/agentChatWatchedRunLive.ts');
const refresh = await imp('app/studio/_components/containers/agentChatSettledRunRefresh.ts');
const storage = await imp('app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts');
const { createEmptyCodevalancheAgentRunState, reduceCodevalancheAgentRunState } = await imp('lib/agent/codevalancheAgentRunStateReducer.ts');
const { buildCodevalancheAgentStudioProjection } = await imp('lib/agent/codevalancheAgentStudioProjection.ts');
const client = await imp('lib/agent/codevalancheAgentStudioClient.ts');
const statusTable = await imp('lib/agent/codevalancheAgentRunStatusTable.ts');
const { pendingDesktopJournalVerifications } = await imp('lib/desktop/codevalancheDesktopQuickAsk.ts');
const { isOlderAgentChatHandoffProjection } = await imp('app/studio/_components/containers/agentChatRunHandoff.ts');
const hydration = await imp('app/studio/_components/containers/agentChatInterruptedRunHydration.ts');
const { createInitialStudioState, studioReducer } = await imp('app/studio/_state/studioReducer.ts');
const handlers = await imp('app/studio/_components/containers/agentChatRunEventHandlers.ts');
const watched = await imp('app/studio/_components/containers/agentChatWatchedRun.ts');
const { createRunStreamSeats } = await imp('lib/client-runtime/codevalancheRunStreamSeatPlan.ts');
const transcriptRead = await imp('app/studio/_components/containers/agentChatSettledRunTranscriptRead.ts');
const { projectCodevalancheStudioConversationReadModel } = await imp('app/studio/_components/containers/codevalancheStudioConversationProjection.ts');

const source = fs.readFileSync(path.join(ROOT, 'app/studio/_components/containers/useAgentChatRunObservation.ts'), 'utf8');
const tree = ts.createSourceFile('hook.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function extractEffect(marker) {
  let result;
  function visit(n) {
    if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && n.expression.expression.getText(tree) === 'useEffect' && n.getText(tree).includes(marker)) result = n.getText(tree);
    ts.forEachChild(n, visit);
  }
  visit(tree);
  assert.ok(result, marker);
  return ts.transpileModule(result, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
function execute(code, scope) { new Function(...Object.keys(scope), code)(...Object.values(scope)); }
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function journal(runId, { changed = false, decided = changed, finished = true, at = '2026-10-15T05:00:00.000Z' } = {}) {
  const events = [];
  const add = (kind, payload) => events.push({ v: 1, runId, seq: events.length + 1, ts: at, kind, payloadV: 1, payload });
  add('run.started', {
    actor: { id: 'synthetic-user', kind: 'local_user' },
    workspace: { id: 'ws', rootRef: 'local:C:/synthetic-workspace', conversationId: 'conversation' }, goal: null,
    engine: { selectedModelId: 'codex:gpt-test', source: 'manual' }, permissionMode: 'ask', permissionSnapshot: [],
    fullAccessAuthority: null, retryOfRunId: null, parentRunId: null, correlationId: 'synthetic-correlation',
  });
  const tool = { toolCallId: 'tool-synthetic', capabilityId: 'external_agent.run', providerId: 'external-agent' };
  add('tool.requested', { ...tool, input: { workspaceRoot: 'C:/synthetic-workspace', prompt: 'Change one file.', displayPrompt: 'Change one file.' }, cancelPolicy: 'boundary_only' });
  add('tool.started', { ...tool, startedAt: at });
  if (finished || changed) {
    add('tool.resolved', { ...tool, output: {
      worktreePath: 'C:/synthetic-workspace', exitCode: 0, assistantMessage: 'The file change and final answer are complete.', evidenceCount: 0,
      diffArtifact: { artifactId: 'artifact-synthetic', format: 'unified_diff', content: changed ? 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n' : '' },
    } });
  }
  if (decided) add('external_diff.decided', { ...tool, approvalId: `external_diff_${tool.toolCallId}`, artifactId: 'artifact-synthetic', decision: 'apply', result: 'applied', applied: true, disposedSandbox: false, changedPaths: ['a.txt'], worktreePath: 'C:/synthetic-workspace', diffSha256: 'a'.repeat(64) });
  if (finished) add('run.finished', { reason: 'completed' });
  let state = createEmptyCodevalancheAgentRunState();
  for (const event of events) state = reduceCodevalancheAgentRunState(state, event);
  return { events, state, projection: buildCodevalancheAgentStudioProjection({ state, events }) };
}
function syntheticFetch(fixture) {
  return async url => {
    const afterSeq = Number(new URL(url, 'http://synthetic').searchParams.get('afterSeq') ?? 0);
    return { ok: true, status: 200, json: async () => ({ requestId: 'req-synthetic', ok: true, runId: fixture.state.runId, state: fixture.state, events: fixture.events.filter(e => e.seq > afterSeq) }) };
  };
}

// The production poll effect, with only the network/read boundary and timers stood in for.
async function runWatchedCompletion(status, firstFailure = null, permanentFailure = null, lifecycleOwnsRun = false) {
  const runId = `run-${status}`;
  let reads = 0, clock = Date.now();
  let state = createInitialStudioState({ previewSession: null });
  let fixture = journal(runId, { changed: status !== 'finished', decided: status === 'external_diff_decided', finished: status !== 'external_diff_ready' });
  if (status === 'failed' || status === 'cancelled') {
    const base = journal(runId,{finished:false});
    const events = [...base.events];
    const add = (kind,payload) => events.push({v:1,runId,seq:events.length+1,ts:'2026-10-15T05:01:00Z',kind,payloadV:1,payload});
    add('tool.stdout',{toolCallId:'tool-synthetic',chunk:JSON.stringify({format:'codevalanche.assistant_delta.v1',text:'Partial answer retained.',itemId:'message',done:false})});
    // A Stop lands first, then cuts the tool off and ends the run (P10); a
    // failure has no Stop before it.
    if (status === 'cancelled') add('run.cancel.requested',{reason:'user'});
    add('tool.failed',{toolCallId:'tool-synthetic',error:{code:'fixture_interrupted',message:'Fixture stop'}});
    add(status === 'failed' ? 'run.failed' : 'run.cancelled',status === 'failed' ? {error:{code:'fixture_failure',message:'Fixture failure'}} : {reason:'user'});
    const state=events.reduce(reduceCodevalancheAgentRunState,createEmptyCodevalancheAgentRunState());
    fixture={events,state,projection:buildCodevalancheAgentStudioProjection({state,events})};
  }
  assert.equal(fixture.projection.status, status);
  const events = fixture.events;
  const projections = [], requests = [], cleanups = [];
  // The poll keeps one safety-read timeout armed; this fake clock fires it.
  const timers = new Map(); let timerId = 0;
  const telemetry = handlers.createAgentChatHarnessTelemetry();
  const projection = fixture.projection;
  const completedWatchedRunRef = { current: null };
  const serverUser = { id: `message:desktop-run-user:${runId}`, kind: 'user', title: 'You', body: 'Change one file.', createdAt: events[0].ts, relatedId: runId };
  let serverEntries = [serverUser];
  const scope = {
    ...live, ...watched, ...activity, ...refresh, ...proofClient, ...proofPolicy, ...statusTable,
    // No submit handoff is pending: the hook's ports give no handoff, so it reads null.
    handoff: null, pendingHandoff: null,
    pendingDesktopJournalVerifications, isOlderAgentChatHandoffProjection,
    openingRunKey: null, openingRunRef: {current:null}, observationScopeKey: 'scope', resolveLedger: id => live.resolveAgentChatWatchedRunLedger(scope.watchedRunLedgerRef, id),
    codevalancheRunStreamSeats: createRunStreamSeats(),
    Date: {now:()=>clock}, isCodevalancheAgentStudioRestoreDefinitive: client.isCodevalancheAgentStudioRestoreDefinitive,
    useEffect: effect => { cleanups.push(effect()); },
    captureModelAuthorityTicket: () => 'ticket', isModelAuthorityTicketCurrent: () => true,
    desktopAgentProjection: { runId, status: 'running_external_agent' }, agentChatRunActivity: { isRunning: true },
    activeConversationKey: 'ws:conversation', modelAuthorityEpoch: 'epoch', modelAuthorityIdentity: 'identity',
    chat: { selectedChatModelId: 'synthetic:model', isRunningAgent: false }, watchedRunLedgerRef: { current: null },
    completedWatchedRunRef, desktopAgentRunPollReadRef: { current: null },
    harnessTelemetryByConversationRef: { current: new Map([['ws:conversation', telemetry]]) },
    directRunServerRunIdsRef: { current: new Map() }, activeStudioRunRegistry: { isActive: () => lifecycleOwnsRun, getServerRunId: () => null },
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: (_key, action) => { state = studioReducer(state, action); },
    handleCodevalancheDesktopProtocolStreamEvent: (conversationKey, assistantEntryId, event) => handlers.applyAgentChatDesktopProtocolStreamEvent({ conversationKey, assistantEntryId, event, telemetry, getConversationChatState: () => state.chat, dispatchChatActionForConversation: (_key, action) => { state = studioReducer(state, action); } }),
    setDesktopAgentProjection: p => projections.push(p), refreshDesktopAgentRunHistory() {},
    getActiveRunContext: () => ({ conversationKey: 'ws:conversation' }), requestSettledRunRefresh: id => {
      requests.push(id);
      // Synthetic HTTP refresh response: the server has already saved this turn.
      serverEntries = projection.assistantMessage ? [serverUser, { id: `message:desktop-run-agent:${runId}`, kind: 'agent', title: 'Assistant', body: projection.assistantMessage, createdAt: events.at(-1).ts, relatedId: runId }] : [serverUser];
    },
    queueClaimLedgerRef: { current: new Map() }, reportRunOutcome() {},
    input: { selectedWorkspace: { id: 'ws' }, conversationId: 'conversation' }, persistStudioChatWatchedRunSteerCut() {},
    resetAgentChatWatchedRunTelemetry: (_telemetry, id) => handlers.resetAgentChatHarnessTelemetryForRun(telemetry, id),
    readAgentChatWatchedRun: ({ ledger, onNewEvents, isCurrent }) => {
      reads++;
      const failure = permanentFailure || (reads === 1 ? firstFailure : null);
      if (failure) return client.restoreCodevalancheAgentStudioRun({runId,fetchImpl:async()=>Response.json({ok:false,error:failure==='gone'?'run_not_found':'temporarily_unavailable'},{status:failure==='gone'?404:503})});
      return client.restoreCodevalancheAgentStudioRunSince({ ledger, onNewEvents, isCurrent, fetchImpl: syntheticFetch(fixture) });
    },
    // Keep live attachment inert so the real poll's cursor read runs deterministically.
    startAgentChatWatchedRunLive: ({ catchUp }) => { void catchUp(); return { stop() {} }; }, observeAgentChatWatchedRun() {},
    window: { setTimeout: (cb, ms) => { timers.set(++timerId, { cb, at: clock + ms }); return timerId; }, clearTimeout: id => { timers.delete(id); } },
    performance: { now: () => clock },
  };
  execute(extractEffect('async function refreshActiveDesktopAgentRun()'), scope);
  await flush();
  // The quiet safety reads, while the effect is still the current one: a
  // published projection with a new status re-runs the real effect (its
  // dependencies name that status), which this harness does not, so it stops
  // firing there. A run that stays live gets the two reads the old 5 s poll
  // gave, and a failing first read one more.
  const effectCurrent = () => (projections.at(-1)?.status ?? scope.desktopAgentProjection.status) === scope.desktopAgentProjection.status;
  const fireNextTimer = async () => {
    const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) return false;
    timers.delete(next[0]); clock = Math.max(clock, next[1].at);
    await next[1].cb(); await flush();
    return true;
  };
  for (let fired = 0; fired < (firstFailure || permanentFailure ? 3 : 2) && effectCurrent(); fired++) if (!await fireNextTimer()) break;
  const localEntries = state.chat.localEntries;
  const serverReadRequests = [];
  const reader = transcriptRead.createAgentChatSettledRunTranscriptReader({ request: id => serverReadRequests.push(id) });
  reader.observe({ conversationKey: 'ws:conversation', projection, serverEntries: [], localEntries });
  reader.cancel();
  for (const cleanup of cleanups) cleanup?.();
  const terminalHistoryHydration = hydration.selectAgentChatUnobservedTerminalRunToHydrate({
    workspaceId: 'ws', conversationId: 'conversation', projection,
    runHistory: [{ runId, workspaceId: 'ws', conversationId: 'conversation', status, startedAt: events[0].ts }],
    entries: [{ id: `message:desktop-run-user:${runId}`, kind: 'user', relatedId: runId }], lifecycleOwnsRun: false,
    observedRunId: completedWatchedRunRef.current?.runId, isAlreadyAttempted: () => false,
  });
  const renderedModel = projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries });
  return { reads, publishedStatuses: projections.map(p=>p?.status), status, requests, supplementalTranscriptReads: serverReadRequests, terminalHistoryHydration, assistantBody: localEntries.find(e => e.role === 'assistant')?.body ?? null, assistantStatus: localEntries.find(e => e.role === 'assistant')?.status,
    renderedAssistantBodies: renderedModel.turns.filter(t => t.role === 'assistant').map(t => t.body), projectedFinalAnswer: projection.assistantMessage, projectionCount: projections.length };
}

// The production opened-conversation effect after an authoritative read returns a live, quiet run.
async function runOpenQuiet(ageMinutes, gated = false, viaUrl = false) {
  const runId = `run-quiet-${ageMinutes}`;
  const now = Date.now();
  const fixture = journal(runId, { finished: false, at: new Date(now - ageMinutes * 60000).toISOString() });
  const projection = { ...fixture.projection, ...(gated ? { pendingApproval: { approvalId: 'approval' } } : {}) };
  const cleared = [], presented = [], saved = [], settled = [];
  const scope = {
    useEffect: effect => { effect(); }, captureModelAuthorityTicket: () => 'ticket', isModelAuthorityTicketCurrent: () => true,
    refreshDesktopAgentRunHistory() {}, buildAgentChatDesktopRunOpenRestoreKey: (key, epoch) => `${key}:${epoch}`,
    activeConversationKey: 'ws:conversation', modelAuthorityEpoch: 'epoch', modelAuthorityIdentity: 'identity',
    input: { selectedWorkspace: { id: 'ws', rootDir: 'C:/synthetic-workspace' }, conversationId: 'conversation' },
    resolveCodevalancheDesktopStudioWorkspaceRoot: w => w.rootDir,
    readDesktopAgentRunIdFromUrl: () => viaUrl ? runId : null, desktopRunIdUrlAuthorityRef: { current: null },
    writeStoredDesktopAgentRunId: (...args) => saved.push(args), readStoredDesktopAgentRunId: () => runId,
    clearStoredDesktopAgentRunId: (...args) => cleared.push(args),
    setDesktopAgentProjection: p => presented.push(p), setDesktopRunOpenRestoreSettledKey: key => settled.push(key),
    restoreCodevalancheAgentStudioRun: async () => ({ ...await client.restoreCodevalancheAgentStudioRun({ runId, fetchImpl: syntheticFetch(fixture) }), projection }),
    interruptedRunHydrationAttemptsRef: { current: new Set() },
    shouldRestoreCodevalancheDesktopAgentProjection: storage.shouldRestoreCodevalancheDesktopAgentProjection,
    isCodevalancheAgentStudioRestoreDefinitive: () => false, fetch() {},
  };
  scope.beginOpeningRead = id => ({ promise: scope.restoreCodevalancheAgentStudioRun({runId:id}), canPublish: () => true, finish() {}, abort() {} });
  execute(extractEffect('const storedRunId ='), scope);
  await flush();
  const history = [{ runId, workspaceId: 'ws', conversationId: 'conversation', status: projection.status, startedAt: fixture.events[0].ts }];
  const fallbackInterrupted = hydration.selectAgentChatOpenRunToHydrate({ conversationId: 'conversation', projection: presented.at(-1) ?? null, runHistory: history, isAlreadyAttempted: () => false });
  const fallbackTerminal = hydration.selectAgentChatUnobservedTerminalRunToHydrate({ workspaceId: 'ws', conversationId: 'conversation', projection: presented.at(-1) ?? null, runHistory: history, entries: [], lifecycleOwnsRun: false, isAlreadyAttempted: () => false });
  return { ageMinutes, gated, authoritativeStatus: projection.status, storageCleared: cleared.length, presentedStatus: presented.at(-1)?.status ?? null, projectionDiscarded: presented.at(-1) === null, restoreSettled: settled.length, fallbackInterrupted, fallbackTerminal };
}


test('quiet authoritative live run is retained after eleven minutes without timeline events', async () => {
  const result = await runOpenQuiet(11);
  assert.equal(result.storageCleared,0);
  assert.equal(result.projectionDiscarded,false);
  assert.equal(result.presentedStatus,'running_external_agent');
});
for (const [age,gated] of [[9,false],[11,true]]) test(`healthy quiet restoration ${age} minutes gated=${gated}`, async () => {
  const result=await runOpenQuiet(age,gated);
  assert.equal(result.storageCleared,0);
  assert.equal(result.projectionDiscarded,false);
});
test('watched diff final requests one transcript adoption and shows its nonempty answer', async () => {
  const result=await runWatchedCompletion('external_diff_decided');
  assert.equal(result.requests.length,1);
  assert.deepEqual(result.renderedAssistantBodies,['The file change and final answer are complete.']);
});
test('healthy watched finished adopts its answer once', async () => {
  const result=await runWatchedCompletion('finished');
  assert.equal(result.requests.length,1);
  assert.deepEqual(result.renderedAssistantBodies,['The file change and final answer are complete.']);
});
test('the shared terminal table keeps diff-ready nonterminal and partial failure/cancel settled', () => {
  for (const status of ['finished','failed','cancelled','external_diff_decided']) {
    assert.equal(activity.didCodevalancheDesktopAgentRunSettle('running_external_agent',status),true,status);
    assert.equal(activity.didCodevalancheDesktopAgentRunSettle(status,status),false,status);
  }
  for (const status of ['running_external_agent','external_diff_ready','interrupted']) {
    assert.equal(activity.didCodevalancheDesktopAgentRunSettle('running',status),false,status);
  }
});
test('restoration retains quota checkpoints, terminal runs and unknown event age', () => {
  const running=journal('run-quiet',{finished:false}).projection;
  for (const status of ['paused_quota','claimed','started','resumed']) {
    assert.equal(storage.shouldRestoreCodevalancheDesktopAgentProjection(running,Date.now()+86400000,{status}),true);
  }
  assert.equal(storage.shouldRestoreCodevalancheDesktopAgentProjection(journal('done').projection,Date.now()+86400000),true);
  assert.equal(storage.shouldRestoreCodevalancheDesktopAgentProjection({...running,timeline:[]}),true);
});

test('the watched successor retries a transient read and attaches the same id without replaying Continue',async()=>{
  const result=await runWatchedCompletion('finished','reconnecting');
  assert.equal(result.reads,2);
  assert.equal(result.requests.length,1);
  assert.deepEqual(result.renderedAssistantBodies,['The file change and final answer are complete.']);
});
test('definitively gone watched successor stops reads and publishes its authoritative refusal',async()=>{
  const result=await runWatchedCompletion('finished',null,'gone');
  assert.equal(result.reads,1);
  assert.deepEqual(result.publishedStatuses,['failed']);
  assert.equal(result.requests.length,0);
});
for(const status of ['failed','cancelled'])test(`watched ${status} preserves streamed partial text until a server copy exists`,async()=>{
  const result=await runWatchedCompletion(status);
  assert.equal(result.requests.length,1);
  assert.deepEqual(result.renderedAssistantBodies,[status==='cancelled'?'Partial answer retained.\n\nThe run was stopped.':'Partial answer retained.']);
});
test('a lifecycle-owned final does not request a second watched transcript refresh',async()=>{
  const result=await runWatchedCompletion('external_diff_decided',null,null,true);
  assert.equal(result.requests.length,0);
});
test('an explicit quiet run URL is restored under its own authority',async()=>{
  const result=await runOpenQuiet(11,false,true);
  assert.equal(result.storageCleared,0);assert.equal(result.presentedStatus,'running_external_agent');
});
