import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

async function mount(t: test.TestContext, fast: boolean) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import {CodevalancheStudioBootGateProvider} from '@/app/studio/_components/boot/CodevalancheStudioBootGate';
const fetchOther=window.fetch.bind(window);window.fetch=(url,init)=>url==='/api/codevalanche-desktop/settings'?Promise.resolve(Response.json({ok:false},{status:503})):fetchOther(url,init);
window.loads=[];window.replacements=[];window.holds=new Set();window.params=new URLSearchParams('workspaceId=kept&conversationId=deleted');
const register={hold:id=>window.holds.add(id),release:id=>window.holds.delete(id)};
const root=createRoot(document.getElementById('root'));
window.render=()=>root.render(<CodevalancheStudioBootGateProvider register={register}><CodevalancheStudioClientBootstrap parallelReads={${fast}} /></CodevalancheStudioBootGateProvider>);
window.render();window.__ready=true;
`, stubsBySpec: {
    'next/navigation': `const router={replace:href=>window.replacements.push(href)};exports.useSearchParams=()=>window.params;exports.useRouter=()=>router;exports.notFound=()=>null;`,
  }, stubsByModule: {
    'app/studio/_components/CodevalancheStudioShell': `const React=require('react');exports.CodevalancheStudioShell=()=>React.createElement('output',null,'correct conversation');`,
    'app/studio/_components/boot/loadCodevalancheStudioBootstrap': `exports.loadCodevalancheStudioBootstrap=input=>new Promise(resolve=>window.loads.push({input,resolve}));`,
    'lib/codevalanche/session/useCodevalancheSession': `exports.useCodevalancheSession=()=>({session:{tenantId:'a',userId:'user'},authorized:true,sessionGeneration:1});`,
  } }))
}

for (const fast of [true, false]) test(`redirect keeps the first surface covered until its destination is ready: fast=${fast}`, async t => {
  const { page, errors } = await mount(t, fast)
  await page.waitForFunction(() => window.loads.length === 1)
  assert.equal(await page.evaluate(() => window.holds.size), 1)
  await page.evaluate(() => window.loads[0].resolve({ kind: 'redirect', href: '/studio?workspaceId=kept' }))
  await page.waitForFunction(() => window.replacements.length === 1)
  assert.equal(await page.evaluate(() => window.holds.size), fast ? 1 : 0, 'optimized boot cannot fade over a redirect without conversation content')
  await page.evaluate(() => { window.params = new URLSearchParams('workspaceId=kept'); window.render() })
  await page.waitForFunction(() => window.loads.length === 2)
  if (fast) assert.equal(await page.evaluate(() => window.holds.size), 1)
  await page.evaluate(() => window.loads[1].resolve({ kind: 'ready', props: { selected: { workspace: { id: 'kept' }, selectedConversationId: 'saved', conversationSummaries: [] } } }))
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'correct conversation')
  assert.equal(await page.evaluate(() => window.holds.size), 0)
  assert.deepEqual(errors, [])
})
