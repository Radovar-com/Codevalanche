import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

const fixture = () => buildCodevalancheChromiumBundle({
  entry: `
    import React from 'react';
    import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
    globalThis.params=new URLSearchParams();globalThis.loads=[];globalThis.mounts=0;
    globalThis.release=()=>{};
    globalThis.session={session:{tenantId:'tenant-a',userId:'user-a'},authorized:true,sessionGeneration:1};
    const root=createRoot(document.getElementById('root'));
    globalThis.render=()=>flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));
    globalThis.route=search=>{globalThis.params=new URLSearchParams(search);globalThis.render()};
    globalThis.ready=selected=>({kind:'ready',props:{composerDraftStorageSubject:{tenantId:'tenant-a',userId:'user-a'},
      workspaces:[{id:'tasks',reservedRole:'tasks_home'}],selected:selected?{workspace:{id:selected},conversationSummaries:[],selectedConversationId:'draft-new'}:null,
      missingIdentity:null,initialTab:'preview',initialTabRequested:false,projectContext:null}});
    globalThis.finish=async(index,result)=>{globalThis.loads[index].resolve(result);await new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));};
    globalThis.render();globalThis.__ready=true;
  `,
  stubsBySpec: {
    'next/navigation': `
      const React=require('react');const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={push:()=>{},replace:()=>{},refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};
      exports.useSearchParams=()=>globalThis.params;exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.notFound=()=>null;
    `,
  },
  stubsByModule: {
    'lib/codevalanche/session/useCodevalancheSession': `exports.useCodevalancheSession=()=>globalThis.session;`,
    'lib/localization/codevalancheStudioLocalization': `exports.useCodevalancheStudioLocalization=()=>({t:key=>key});`,
    'app/studio/_components/boot/CodevalancheStudioBootGate': `exports.useCodevalancheStudioBootHold=()=>globalThis.release;`,
    'app/studio/_components/boot/loadCodevalancheStudioBootstrap': `exports.loadCodevalancheStudioBootstrap=input=>new Promise(resolve=>globalThis.loads.push({input,resolve}));`,
    'app/studio/_components/CodevalancheStudioShell': `
      const React=require('react');exports.CodevalancheStudioShell=props=>{
        React.useLayoutEffect(()=>{globalThis.mounts++},[]);
        return React.createElement('output',{'data-testid':'shell'},props.selected?.workspace.id||'verified empty Studio');
      };
    `,
  },
})

test('verified empty Studio stays visible while Tasks draft props arrive', async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => (globalThis as any).loads.length === 1)
  await page.evaluate(() => (globalThis as any).finish(0, (globalThis as any).ready(null)))
  await page.getByTestId('shell').waitFor()
  await page.evaluate(() => (globalThis as any).route('workspaceId=tasks&conversationId=draft-new'))
  await page.waitForFunction(() => (globalThis as any).loads.length === 2)
  assert.equal(await page.getByTestId('shell').count(), 1, 'the last verified empty surface must not become a screen-reader-only placeholder')
  assert.equal(await page.getByTestId('shell').textContent(), 'verified empty Studio')
  await page.evaluate(() => (globalThis as any).finish(1, (globalThis as any).ready('tasks')))
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'tasks')
  assert.equal(await page.evaluate(() => (globalThis as any).mounts), 1)
  assert.deepEqual(errors, [])
})

test('an account change still removes the empty surface and refuses its late selection', async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => (globalThis as any).loads.length === 1)
  await page.evaluate(() => (globalThis as any).finish(0, (globalThis as any).ready(null)))
  await page.getByTestId('shell').waitFor()
  await page.evaluate(() => (globalThis as any).route('workspaceId=tasks&conversationId=draft-new'))
  await page.waitForFunction(() => (globalThis as any).loads.length === 2)
  await page.evaluate(() => { (globalThis as any).session={session:{tenantId:'tenant-b',userId:'user-b'},authorized:true,sessionGeneration:2};(globalThis as any).render() })
  assert.equal(await page.getByTestId('shell').count(), 0)
  await page.evaluate(() => (globalThis as any).finish(1, (globalThis as any).ready('tasks')))
  assert.equal(await page.getByTestId('shell').count(), 0)
  assert.deepEqual(errors, [])
})
