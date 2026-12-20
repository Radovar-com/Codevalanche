import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

// Live grading of 1.1.69.7: after New project the previous project ("Creator") stayed on screen under
// "Loading project chats..." for about 60 s. While the desktop route holds the previous project's shell
// for the new one, that shell keeps living: its runs settling and the sidebar's coordinator poll ask for
// router.refresh() every few seconds. Each refresh restarted the new project's read from scratch, so a
// read slower than the gap between two refreshes never landed. A refresh asked by the held shell must
// not throw away the read of the route it is waiting for.
async function mount(t: test.TestContext) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: `
import React from 'react';
import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
window.__afterReactWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
import {createRoot} from 'react-dom/client';
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import {CodevalancheStudioBootGateProvider} from '@/app/studio/_components/boot/CodevalancheStudioBootGate';
const fetchOther=window.fetch.bind(window);window.fetch=(url,init)=>url==='/api/codevalanche-desktop/settings'?Promise.resolve(Response.json({ok:false},{status:503})):fetchOther(url,init);
window.loads=[];window.params=new URLSearchParams('workspaceId=creator&conversationId=c1');
const register={hold:()=>{},release:()=>{}};
const root=createRoot(document.getElementById('root'));
window.render=()=>root.render(<CodevalancheStudioBootGateProvider register={register}><CodevalancheStudioClientBootstrap parallelReads={false} /></CodevalancheStudioBootGateProvider>);
window.render();window.__ready=true;
`, stubsBySpec: {
    'next/navigation': `const router={replace(){},push(){},refresh(){}};exports.useSearchParams=()=>window.params;exports.useRouter=()=>router;exports.notFound=()=>null;`,
  }, stubsByModule: {
    // The shell asks for a refresh the way it does in the app: through the router its provider hands it.
    'app/studio/_components/CodevalancheStudioShell': `const React=require('react');const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      exports.CodevalancheStudioShell=p=>{const router=React.useContext(AppRouterContext);window.shellRefresh=()=>router.refresh();
        return React.createElement('output',{'data-pending':String(!!p.routePending)},p.selected.workspace.id)};`,
    'app/studio/_components/boot/loadCodevalancheStudioBootstrap': `exports.loadCodevalancheStudioBootstrap=input=>new Promise(resolve=>window.loads.push({input,resolve}));`,
    'lib/codevalanche/session/useCodevalancheSession': `exports.useCodevalancheSession=()=>({session:{tenantId:'a',userId:'user'},authorized:true,sessionGeneration:1});`,
  } }))
}
const ready = (id: string) => ({ kind: 'ready', props: { selected: { workspace: { id }, selectedConversationId: 'c', conversationSummaries: [] } } })

test('a refresh asked by the held previous project does not restart the new project read', async t => {
  const { page, errors } = await mount(t)
  await page.waitForFunction(() => (window as any).loads.length === 1)
  await page.evaluate(r => (window as any).loads[0].resolve(r), ready('creator'))
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'creator')

  // New project: the route moves on; the previous shell stays, held, while the new route is read.
  await page.evaluate(() => { (window as any).params = new URLSearchParams('workspaceId=nova&conversationId=coord'); (window as any).render() })
  await page.waitForFunction(() => (window as any).loads.length === 2)
  await page.waitForFunction(() => document.querySelector('output')?.getAttribute('data-pending') === 'true')

  // The held shell's runs settle and its coordinator poll moves: three refreshes during the wait.
  for (let i = 0; i < 3; i++) { await page.evaluate(async () => { (window as any).shellRefresh(); await (window as any).__afterReactWork() }) }
  assert.equal(await page.evaluate(() => (window as any).loads.length), 2, 'no new read was started')
  assert.equal(await page.evaluate(() => (window as any).loads[1].input.signal.aborted), false, 'the new project read was kept')

  await page.evaluate(r => (window as any).loads[1].resolve(r), ready('nova'))
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'nova')
  assert.equal(await page.locator('output').getAttribute('data-pending'), 'false')

  // Once landed, a refresh reads again as before.
  await page.evaluate(() => (window as any).shellRefresh())
  await page.waitForFunction(() => (window as any).loads.length === 3)
  assert.equal(await page.evaluate(() => (window as any).loads[2].input.searchParams.get('workspaceId')), 'nova')
  assert.deepEqual(errors, [])
})
