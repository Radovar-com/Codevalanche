import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const ROOT = process.cwd();
const require = createRequire(path.join(ROOT, 'package.json'));
const ts = require('typescript');
const source = fs.readFileSync(path.join(ROOT, 'app/studio/_components/containers/useAgentChatHarnessTurnDiscovery.ts'), 'utf8');
const tree = ts.createSourceFile('hook.ts', source, ts.ScriptTarget.Latest, true);
let effect;
const visit = node => {
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(tree) === 'useEffect' && node.getText(tree).includes('const ask = async')) effect = node.getText(tree);
  ts.forEachChild(node, visit);
};
visit(tree);
assert.ok(effect);
const retryConstants = new Set([
  'AGENT_CHAT_HARNESS_TURN_POLL_MS',
  'AGENT_CHAT_HARNESS_TURN_STARTUP_RETRIES',
  'AGENT_CHAT_HARNESS_TURN_RETRY_MS',
]);
const privateHelpers = tree.statements.filter(node =>
  (ts.isVariableStatement(node) && node.declarationList.declarations.some(value => retryConstants.has(value.name.getText(tree))))
  || (ts.isFunctionDeclaration(node) && ['planAgentChatHarnessTurnAnswer', 'readAgentChatHarnessTurnAnswer'].includes(node.name?.text))
);
assert.equal(privateHelpers.length, 5);
const compiled = ts.transpileModule(
  [...privateHelpers.map(node => node.getText(tree)), effect].join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;
const { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } = await import('../../lib/client-runtime/codevalancheRouteRequest.ts');
const { codevalancheRoutePath } = await import('../../lib/generated/contracts/workspace-routes/index.ts');
const helpers = await import(pathToFileURL(path.join(ROOT, 'app/studio/_components/containers/useAgentChatHarnessTurnDiscovery.ts')).href);
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };

async function scenario(failureMode, cleanupBeforeRecovery = false) {
  const delays = [], timers = [], followed = [], refreshed = [], calls = [];
  let cleanup, signal;
  const input = { workspaceId: 'ws', conversationId: 'conv', conversationKey: 'ws:conv', runActive: false, projectionRunId: 'old-run', follow: id => followed.push(id), refresh: id => refreshed.push(id) };
  const scope = { ...helpers, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRoutePath,
    useEffect: fn => { cleanup = fn(); }, input, seenByConversationRef: { current: new Map() }, latestRef: { current: input }, setDroppedWork() {},
    setTimeout: (callback, delay) => { delays.push(delay); const timer = { callback, cleared: false }; timers.push(timer); return timer; }, clearTimeout: timer => { timer.cleared = true; },
    document: undefined,
    requestCodevalancheRoute: async (url, init) => {
      assert.equal(init.timeoutMs, 35_000);
      assert.equal(init.priority, 'low');
      signal = init.signal;
      calls.push(String(url));
      if (calls.length === 2 && failureMode === 'throw') throw new TypeError('Synthetic transient connection interruption');
      if (calls.length === 2 && failureMode === '503') return Response.json({ ok: false }, { status: 503 });
      if (calls.length === 2 && failureMode === 'invalid') return Response.json({ok:false});
      if (calls.length === 2 && failureMode === 'terminal') return Response.json({ok:true,kept:false,runId:null,running:false});
      return Response.json({ ok: true, kept: true, runId: calls.length >= 3 ? 'new-background-turn' : null, running: calls.length >= 3 });
    },
  };
  new Function(...Object.keys(scope), compiled)(...Object.values(scope));
  await flush();
  assert.equal(timers.length, 1, 'known kept process schedules its next read');
  const next = timers.shift();
  await next.callback();
  await flush();
  const timersAfterSecondRead = timers.length;
  // A new native background turn now exists. Only a surviving timer can find it.
  if (cleanupBeforeRecovery) cleanup();
  for (const timer of timers.splice(0)) if (!timer.cleared) await timer.callback();
  await flush();
  cleanup();
  assert.equal(signal.aborted, true, 'the view owns the read signal');
  return { delays, failureMode, calls: calls.length, timersAfterSecondRead, followed, refreshed };
}

for(const mode of ['throw','503','invalid']) test(`known-kept discovery retries ${mode} and finds the later turn`,async()=>{
  const result=await scenario(mode);
  assert.equal(result.timersAfterSecondRead,1);
  assert.deepEqual(result.followed,['new-background-turn']);
  assert.ok(result.delays.every(delay=>delay>=5000&&delay<=30000));
});
test('healthy kept discovery follows a new run and an authoritative no-kept/no-running ends polling',async()=>{
  assert.deepEqual((await scenario('none')).followed,['new-background-turn']);
  const terminal=await scenario('terminal');
  assert.equal(terminal.timersAfterSecondRead,0);assert.deepEqual(terminal.followed,[]);
});
test('cleanup cancels a scheduled discovery retry before it can read or follow',async()=>{
  const result=await scenario('503',true);
  assert.equal(result.calls,2);assert.deepEqual(result.followed,[]);
});

test('discovery backoff follows its capped ladder and resets after a healthy answer',async()=>{
  const delays=[],timers=[];
  let cleanup,calls=0;
  const input={workspaceId:'ws',conversationId:'conv',conversationKey:'ws:conv',runActive:false,projectionRunId:null,follow(){},refresh(){}};
  const scope={...helpers,CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,codevalancheRoutePath,input,seenByConversationRef:{current:new Map()},latestRef:{current:input},setDroppedWork(){},document:undefined,
    useEffect:fn=>{cleanup=fn();},
    setTimeout:(callback,delay)=>{delays.push(delay);const timer={callback,cleared:false};timers.push(timer);return timer;},
    clearTimeout:timer=>{timer.cleared=true;},
    requestCodevalancheRoute:async()=>{
      calls++;
      if((calls>=2&&calls<=6)||calls===8)throw new TypeError('Synthetic transport interruption');
      return Response.json({ok:true,kept:calls!==9,runId:null,running:false});
    },
  };
  new Function(...Object.keys(scope),compiled)(...Object.values(scope));
  try {
    await flush();
    for(let step=0;step<8;step++){
      const timer=timers.shift();assert.ok(timer&&!timer.cleared,'each known-kept answer retains exactly one next read');
      await timer.callback();await flush();
    }
    assert.equal(calls,9);
    assert.deepEqual(delays,[5000,5000,10000,20000,30000,30000,5000,5000]);
    assert.equal(timers.length,0,'an authoritative ended process stops asking');
  } finally {cleanup();}
});
