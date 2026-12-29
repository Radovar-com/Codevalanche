import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const browserTime = "2026-11-24T07:07:04.000Z"
let bundle: Promise<string> | undefined

async function mount(t: test.TestContext) {
  bundle ??= buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ProviderQuestionRow } from '@/app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow';
      import { CodevalancheStudioProjectSidebarStatusSlot } from '@/app/studio/_components/CodevalancheStudioProjectSidebarCardParts';
      import { projectSidebarStatusOf } from '@/app/studio/_components/codevalancheStudioProjectSidebarGroupsModel';
      import { useCodevalancheStudioProjectSidebarAgents } from '@/app/studio/_components/useCodevalancheStudioProjectSidebarAgents';
      import { cancelCodevalancheDesktopAgentRun } from '@/app/studio/_components/containers/agentChatDesktopRunCancel';
      import { cancelCodevalancheAgentStudioRun } from '@/lib/agent/codevalancheAgentStudioClient';
      import { buildCodevalancheAgentStudioProjection } from '@/lib/agent/codevalancheAgentStudioProjection';
      import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from '@/lib/agent/codevalancheAgentRunStateHelpers';

      const workspaceId = 'project-fixture', conversationId = 'same-worker', coordinator = 'coordinator';
      const workspace = { id: workspaceId, coordinatorSummary: { coordinatorConversationId: coordinator } };
      const projectsPath = '/api/codevalanche/workspaces/' + workspaceId + '/projects';
      const discovery = { workspaceId, conversationId: coordinator, scopeKey: 'fixture-scope',
        readUrl: projectsPath + '/attention?conversationId=' + coordinator,
        streamUrl: projectsPath + '/attention/stream?conversationId=' + coordinator };
      const question = { requestId: 'question-a', questions: [{ id: 'choice', prompt: 'Choose a name',
        options: [{ id: 'one', label: 'One' }], multiSelect: false, allowOther: false }] };
      const cancelled = { ...createEmptyCodevalancheAgentRunState(), runId: 'run-a', status: 'cancelled' };
      const initialProjection = buildCodevalancheAgentStudioProjection({ state: {
        ...createEmptyCodevalancheAgentRunState(), runId: 'run-a', status: 'running',
      } });
      let task = { runId: 'run-a', state: 'working', updatedAt: '2026-11-24T07:06:30.000Z', revision: 1 };
      const streams = new Set(), posts = [], viewReads = [], actions = [];
      let releaseCancel;
      const encoder = new TextEncoder();
      window.__stopFixture = {
        posts, viewReads, actions,
        publish(runId, state, updatedAt) {
          task = { runId, state, updatedAt, revision: task.revision + 1 };
          const hint = { registryRevision: task.revision, materializationRevision: 1 };
          for (const stream of streams) stream.enqueue(encoder.encode('data: ' + JSON.stringify(hint) + '\\n\\n'));
        },
        complete(ok) {
          const reply = ok ? { requestId: 'ack-a', ok: true, runId: 'run-a', stoppedRunId: 'run-a', state: cancelled }
            : { requestId: 'denied-a', ok: false, runId: 'run-a', error: 'run_cancel_refused' };
          releaseCancel(Response.json(reply, { status: ok ? 200 : 403 }));
        },
      };
      window.fetch = async (target, init = {}) => {
        const url = new URL(String(target), location.href);
        if (url.pathname === '/api/codevalanche/auth/session') {
          return Response.json({ ok: true, session: { tenantId: 'fixture', userId: 'operator' } });
        }
        if (url.pathname === projectsPath && url.searchParams.get('attentionDiscovery') === '1') {
          return Response.json({ ok: true, discovery });
        }
        if (url.pathname === projectsPath && url.searchParams.get('view') === 'overview') {
          viewReads.push({ ...task, scope: new Headers(init.headers).get('X-Codevalanche-Projects-View'),
            conversationId: url.searchParams.get('conversationId') });
          return Response.json({ ok: true, view: { coordinatorConversationId: coordinator, lifecycle: 'active', threads: [], tasks: [{
            assignmentId: 'assignment-work', threadId: 'assignment-work', assignmentRevision: task.revision, taskRevision: task.revision, conversationId,
            state: task.state, nativeWorking: task.state === 'working', updatedAt: task.updatedAt, title: 'Worker in the same conversation',
          }] } });
        }
        if (url.pathname === projectsPath + '/attention') {
          return Response.json({ ok: true, registryRevision: task.revision, materializationRevision: 1, blocks: [] });
        }
        if (url.pathname === projectsPath + '/attention/stream') {
          let stream;
          const close = () => { if (streams.delete(stream)) stream.close(); };
          init.signal?.addEventListener('abort', close, { once: true });
          return new Response(new ReadableStream({ start(value) { stream = value; streams.add(value); }, cancel() { streams.delete(stream); } }),
            { headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname === '/api/codevalanche-desktop/agent/runs/run-a/cancel' && init.method === 'POST') {
          posts.push({ path: url.pathname, method: init.method, body: JSON.parse(init.body) });
          return new Promise(resolve => { releaseCancel = resolve; });
        }
        if (url.pathname === '/api/codevalanche-desktop/agent/runs/run-a/events') {
          return Response.json({ requestId: 'events-a', ok: true, runId: 'run-a', state: cancelled, events: [] });
        }
        throw new Error('Unexpected synthetic request: ' + url.pathname);
      };
      function Fixture() {
        const [projection, setProjection] = useState(initialProjection);
        const [outcome, setOutcome] = useState('idle');
        const [error, setError] = useState(null);
        const agent = useCodevalancheStudioProjectSidebarAgents(workspace).get(conversationId);
        const status = projectSidebarStatusOf({ signal: null, agent });
        async function cancel() {
          setOutcome('pending');
          const result = await cancelCodevalancheDesktopAgentRun({
            projection, conversationKey: workspaceId + ':' + conversationId, isAuthorityCurrent: () => true,
            readRunningElapsedMs: () => 60000,
            cancelRun: value => cancelCodevalancheAgentStudioRun({ projection: value, reason: 'user', fetchImpl: fetch }),
            setDesktopAgentProjection: setProjection, refreshRunHistory() {}, setError,
            dispatchChatActionForConversation: (key, action) => actions.push([key, action]),
          });
          setOutcome(result.status);
        }
        return <>
          <ProviderQuestionRow question={question} isSubmitting={outcome === 'pending'} onSubmit={()=>{}} onCancel={cancel}/>
          <output data-testid="stop-outcome">{outcome}</output>
          <output data-testid="stop-error">{error ? 'reported' : ''}</output>
          <output data-testid="project-task-revision">{agent?.revision}</output>
          <CodevalancheStudioProjectSidebarStatusSlot title="Worker in the same conversation" facts={{status, place:null}}/>
        </>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
      window.__ready = true;
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await bundle, { fixedTime: browserTime })
  const card = page.getByTestId("sidebar-card-status")
  await page.getByTestId("project-task-revision").getByText("1", { exact: true }).waitFor({ timeout: 8_000 })
  assert.equal(await card.getAttribute("data-status"), "working")
  const read = () => page.evaluate(() => (window as any).__stopFixture as {
    posts: Array<{ path: string; method: string; body: { id: string; reason: string; autoCancelIfSafe: boolean } }>
    viewReads: Array<{ runId: string; state: string; updatedAt: string; revision: number; scope: string; conversationId: string }>
    actions: Array<[string, { type: string; isRunning?: boolean }]>
  })
  const clickCancel = async () => {
    await page.getByRole("button", { name: "Cancel task", exact: true }).click({ timeout: 8_000 })
    await page.waitForFunction(() => (window as any).__stopFixture.posts.length === 1, undefined, { timeout: 8_000 })
  }
  const complete = async (ok: boolean) => {
    await page.evaluate(value => (window as any).__stopFixture.complete(value), ok)
    await page.getByTestId("stop-outcome").getByText(ok ? "confirmed" : "failed", { exact: true }).waitFor({ timeout: 8_000 })
  }
  const publish = async (runId: string, state: string, updatedAt: string) => {
    await page.evaluate(({ runId, state, updatedAt }) => (window as any).__stopFixture.publish(runId, state, updatedAt), { runId, state, updatedAt })
    await page.getByTestId("project-task-revision").getByText("2", { exact: true }).waitFor({ timeout: 8_000 })
  }
  return { page, card, read, clickCancel, complete, publish, errors }
}

test("a delayed confirmation for run A cannot mark the same conversation's working run B as stopped", async t => {
  const f = await mount(t)
  await f.clickCancel()
  await f.publish("run-b", "working", "2026-11-24T07:06:50.000Z")
  const pending = await f.read()
  assert.deepEqual(pending.viewReads.at(-1), { runId: "run-b", state: "working", updatedAt: "2026-11-24T07:06:50.000Z",
    revision: 2, scope: "fixture-scope", conversationId: "coordinator" })
  assert.equal(await f.card.getAttribute("data-status"), "working")
  assert.ok(Date.parse(pending.viewReads.at(-1)!.updatedAt) < await f.page.evaluate(() => Date.now()))
  await f.complete(true)
  const settled = await f.read()
  assert.equal(settled.posts.length, 1)
  assert.deepEqual(settled.posts[0], { path: "/api/codevalanche-desktop/agent/runs/run-a/cancel", method: "POST",
    body: { id: settled.posts[0].body.id, reason: "user", autoCancelIfSafe: true } })
  assert.ok(settled.posts[0].body.id)
  const displayed = await f.card.getAttribute("data-status")
  t.diagnostic(JSON.stringify({ stop: settled.posts[0].path, nativeView: settled.viewReads.at(-1), displayed }))
  assert.equal(displayed, "working", "the confirmed Stop is for A; Projects still publishes B as working")
  assert.deepEqual(f.errors, [])
})

test("a refused timeline cancellation leaves the live card working", async t => {
  const f = await mount(t)
  await f.clickCancel()
  await f.complete(false)
  assert.equal(await f.page.getByTestId("stop-error").textContent(), "reported")
  assert.ok((await f.read()).actions.every(([, action]) => action.type !== "chat/setRunning"))
  assert.equal(await f.card.getAttribute("data-status"), "working")
  assert.deepEqual(f.errors, [])
})

test("the sidebar card displays stopped when Projects publishes stopped", async t => {
  const f = await mount(t)
  await f.publish("run-a", "stopped", "2026-11-24T07:06:50.000Z")
  assert.equal(await f.card.getAttribute("data-status"), "stopped")
  assert.deepEqual((await f.read()).posts, [])
  assert.deepEqual(f.errors, [])
})
