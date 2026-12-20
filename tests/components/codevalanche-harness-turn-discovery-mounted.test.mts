import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type DiscoveryWitness = { reads: { route: string; priority?: string }[]; followed: string[] }

async function mountDiscovery(t: test.TestContext, followingReadSucceeds: boolean) {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useAgentChatHarnessTurnDiscovery} from '@/app/studio/_components/containers/useAgentChatHarnessTurnDiscovery';
      const witness = window.__discovery = {reads: [], followed: []};
      window.fetch = async (route, init) => {
        witness.reads.push({route: String(route), priority: init.priority});
        if (${followingReadSucceeds} && witness.reads.length === 2) {
          return Response.json({ok: true, kept: true, running: true, runId: 'from-background'});
        }
        return Response.json({ok: false}, {status: 503});
      };
      function Probe() {
        const [runId, setRunId] = useState(null);
        useAgentChatHarnessTurnDiscovery({
          workspaceId: 'workspace/alpha', conversationId: 'conversation?/today', conversationKey: 'fixture:conversation',
          runActive: runId !== null, projectionRunId: runId,
          follow(id) { witness.followed.push(id); setRunId(id); },
          refresh() {},
        });
        return <output>{runId || 'idle'}</output>;
      }
      createRoot(document.getElementById('root')).render(<Probe/>);
      window.__ready = true;
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { fakeClock: true })
  await page.waitForFunction(() => (window as unknown as { __discovery: DiscoveryWitness }).__discovery.reads.length > 0)
  const read = () => page.evaluate(() => (window as unknown as { __discovery: DiscoveryWitness }).__discovery)
  return { page, errors, read }
}

test("discovery follows the external run after a temporary first-read failure", async t => {
  const { page, errors, read } = await mountDiscovery(t, true)
  assert.deepEqual((await read()).followed, [])
  await page.clock.runFor(5_100)
  const witness = await read()
  assert.deepEqual(witness.followed, ["from-background"])
  assert.deepEqual(witness.reads, Array(2).fill({
    route: "/api/codevalanche/workspaces/workspace%2Falpha/conversations/conversation%3F%2Ftoday/harness-turn",
    priority: "low",
  }))
  await page.clock.runFor(20_000)
  assert.equal((await read()).reads.length, 2, "following the run cancels discovery")
  assert.deepEqual(errors, [])
})

test("discovery gives up after two bootstrap retries with no confirmed harness", async t => {
  const { page, errors, read } = await mountDiscovery(t, false)
  await page.clock.runFor(45_000)
  const witness = await read()
  assert.equal(witness.reads.length, 3)
  assert.deepEqual(witness.followed, [])
  assert.deepEqual(errors, [])
})
