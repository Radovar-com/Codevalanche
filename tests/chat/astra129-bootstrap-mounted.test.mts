import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The bootstrap owns the asynchronous boundary; these tests replace the IO
// loader and final shell while exercising the real component and React commits.
const entry = `
import React from 'react';
import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import {CodevalancheStudioBootGateProvider} from '@/app/studio/_components/boot/CodevalancheStudioBootGate';
globalThis.timeline=[];
globalThis.loads=[];
globalThis.shellMounts=[];
globalThis.replacements=[];
globalThis.params=new URLSearchParams(globalThis.initialSearch);
globalThis.sessionListeners=new Set();
globalThis.sessionState={session:{tenantId:'tenant-a',userId:'user-a'},authorized:true,status:'authenticated',sessionGeneration:1,isLoading:false,error:null,errorKind:null};
const root=createRoot(document.getElementById('root'));
const register={hold:(id,kind='essential')=>globalThis.timeline.push('hold:'+kind),release:id=>globalThis.timeline.push('release')};
globalThis.render=()=>flushSync(()=>root.render(<CodevalancheStudioBootGateProvider register={register}><CodevalancheStudioClientBootstrap/></CodevalancheStudioBootGateProvider>));
globalThis.route=search=>{globalThis.params=new URLSearchParams(search);globalThis.render();};
globalThis.changeSession=update=>flushSync(()=>{globalThis.sessionState={...globalThis.sessionState,...update};for(const listener of globalThis.sessionListeners)listener();});
globalThis.finish=async(index,result)=>{globalThis.loads[index].resolve(result);await new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));};
globalThis.ready=(workspaceId,conversationId='thread-'+workspaceId,tenantId='tenant-a',userId='user-a')=>({kind:'ready',props:{composerDraftStorageSubject:{tenantId,userId},workspaces:[{id:workspaceId}],selected:{workspace:{id:workspaceId},selectedConversationId:conversationId,conversationSummaries:[{id:'thread-a'},{id:'thread-b'}]},missingIdentity:null,initialTab:'preview',initialTabRequested:false}});
globalThis.dispose=()=>flushSync(()=>root.unmount());
globalThis.render();
globalThis.__ready=true;
`

const fixture = (search = "workspaceId=project-a&conversationId=thread-a") => buildCodevalancheChromiumBundle({
  entry: `globalThis.initialSearch=${JSON.stringify(search)};\n${entry}`,
  stubsBySpec: {
    "next/navigation": `
      const React=require('react');
      const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={replace:href=>globalThis.replacements.push(href),refresh:()=>globalThis.timeline.push('legacy-refresh')};
      exports.useSearchParams=()=>globalThis.params;
      exports.useRouter=()=>React.useContext(AppRouterContext)||router;
      exports.notFound=()=>{globalThis.timeline.push('not-found');return null;};
    `,
  },
  stubsByModule: {
    "app/studio/_components/CodevalancheStudioShell": `
      const React=require('react');
      const {useRouter}=require('next/navigation');
      exports.CodevalancheStudioShell=props=>{
        React.useLayoutEffect(()=>{globalThis.shellMounts.push(props);},[]);
        globalThis.refreshShell=useRouter().refresh;
        return React.createElement('output',{'data-testid':'shell'},JSON.stringify(props));
      };
    `,
    "app/studio/_components/boot/loadCodevalancheStudioBootstrap": `
      exports.loadCodevalancheStudioBootstrap=input=>{
        globalThis.timeline.push('load');
        return new Promise((resolve,reject)=>globalThis.loads.push({input,resolve,reject}));
      };
    `,
    "lib/codevalanche/session/useCodevalancheSession": `
      const React=require('react');
      exports.useCodevalancheSession=()=>React.useSyncExternalStore(listener=>{globalThis.sessionListeners.add(listener);return()=>globalThis.sessionListeners.delete(listener);},()=>globalThis.sessionState,()=>globalThis.sessionState);
    `,
    "lib/localization/codevalancheStudioLocalization": `
      exports.translateCodevalancheStudio=key=>key;
      exports.useCodevalancheStudioLocalization=()=>({t:key=>key});
    `,
  },
})

test("Astra129 bootstrap holds before loading and mounts the shell only with its complete selection", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 0)
  assert.deepEqual(await page.evaluate(() => globalThis.shellMounts), [])
  assert.deepEqual(await page.evaluate(() => globalThis.timeline.slice(0, 2)), ["hold:essential", "load"])
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts[0].selected.selectedConversationId), "thread-a")
  assert.deepEqual(errors, [])
})

test("Astra129 route changes cancel the old read and reject its late answer", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.route("workspaceId=project-b&conversationId=thread-b"))
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.evaluate(() => globalThis.loads[0].input.signal.aborted), true)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 0)
  await page.evaluate(() => globalThis.finish(1, globalThis.ready("project-b", "thread-b")))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('thread-b'))
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 same-project tab and file route props update without unmounting the shell", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('thread-a'))
  await page.evaluate(() => globalThis.route("workspaceId=project-a&conversationId=thread-a&path=src%2Fmain.ts&tab=code"))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.evaluate(() => globalThis.loads[1].input.searchParams.get('path')), "src/main.ts")
  await page.evaluate(() => {
    const answer = globalThis.ready("project-a", "thread-a")
    answer.props.initialTab = "code"
    answer.props.selected.selectedPath = "src/main.ts"
    return globalThis.finish(1, answer)
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('src/main.ts'))
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("a project switch keeps the shell on screen, told the route is pending, and hands it the new project mounted", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForSelector('[data-testid="shell"]')
  await page.evaluate(() => globalThis.route("workspaceId=project-b&conversationId=thread-b"))
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  // Owner, 8 Nov 2026: the shell covers its old conversation itself; its tabs and sidebar stay usable.
  assert.equal(await page.locator('[inert] [data-testid="shell"]').count(), 0)
  assert.equal(await page.locator('[aria-busy="true"] [data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => JSON.parse(document.querySelector('output')?.textContent ?? "{}").routePending), true)
  await page.evaluate(() => globalThis.finish(1, globalThis.ready("project-b", "thread-b")))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('thread-b'))
  assert.equal(await page.locator('[aria-busy="true"] [data-testid="shell"]').count(), 0)
  assert.equal(await page.evaluate(() => JSON.parse(document.querySelector('output')?.textContent ?? "{}").routePending), false)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 a live conversation change in the selected project preserves the mounted shell and its read cache", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  await page.evaluate(() => globalThis.route("workspaceId=project-a&conversationId=thread-b"))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 a newly materialized draft keeps its shell mounted while the new conversation is validated", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture("workspaceId=project-a&conversationId=draft-new"))
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "draft-new")))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('draft-new'))
  await page.evaluate(() => globalThis.route("workspaceId=project-a&conversationId=cwc-new"))
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.equal(await page.evaluate(() => globalThis.loads[1].input.searchParams.get('conversationId')), "cwc-new")
  await page.evaluate(() => {
    const result = globalThis.ready("project-a", "cwc-new")
    result.props.selected.conversationSummaries.push({id:"cwc-new"})
    return globalThis.finish(1, result)
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('cwc-new'))
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 shell refresh reloads the selection while preserving the mounted shell", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  assert.equal(await page.evaluate(() => typeof globalThis.refreshShell), "function")
  await page.evaluate(() => globalThis.refreshShell())
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  await page.evaluate(() => {
    const result = globalThis.ready("project-a", "thread-a")
    result.props.selected.workspace.name = "After refresh"
    return globalThis.finish(1, result)
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('After refresh'))
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 account change removes the old shell before the next account read completes", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  await page.evaluate(() => globalThis.changeSession({session:{tenantId:'tenant-b',userId:'user-b'},sessionGeneration:2}))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 0)
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.evaluate(() => globalThis.loads[1].input.subject.tenantId), "tenant-b")
  await page.evaluate(() => globalThis.finish(1, globalThis.ready("project-b", "thread-b", "tenant-b", "user-b")))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('tenant-b'))
  assert.deepEqual(errors, [])
})

test("Astra129 a temporary authorization outage preserves the committed shell and makes no new reads", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  await page.evaluate(() => globalThis.changeSession({authorized:false,status:'temporarily-unavailable',error:'Service unavailable'}))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  await page.evaluate(() => globalThis.changeSession({authorized:true,status:'authenticated',error:null}))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 1)
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 temporary authorization loss aborts pending refresh and retains its last committed shell", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  await page.waitForFunction(() => document.querySelector('[data-testid="shell"]') !== null)
  await page.evaluate(() => globalThis.refreshShell())
  await page.waitForFunction(() => globalThis.loads.length === 2)
  await page.evaluate(() => globalThis.changeSession({authorized:false,status:'temporarily-unavailable'}))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.loads[1].input.signal.aborted), true)
  await page.evaluate(() => {
    const answer = globalThis.ready('project-a','thread-a')
    answer.props.selected.workspace.name = 'Stale unauthorized answer'
    return globalThis.finish(1, answer)
  })
  assert.equal(await page.locator('output').innerText().then(text => text.includes('Stale unauthorized answer')), false)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 2)
  await page.evaluate(() => globalThis.changeSession({authorized:true,status:'authenticated'}))
  await page.waitForFunction(() => globalThis.loads.length === 3)
  await page.evaluate(() => globalThis.finish(2, globalThis.ready('project-a','thread-a')))
  assert.equal(await page.evaluate(() => globalThis.shellMounts.length), 1)
  assert.deepEqual(errors, [])
})

test("Astra129 unmount aborts IO and a late redirect cannot navigate", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.dispose())
  assert.equal(await page.evaluate(() => globalThis.loads[0].input.signal.aborted), true)
  await page.evaluate(() => globalThis.finish(0, {kind:'redirect',href:'/studio'}))
  assert.deepEqual(await page.evaluate(() => globalThis.replacements), [])
  assert.deepEqual(errors, [])
})

test("Astra129 sign-out aborts the pending project read and prevents its shell from mounting", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.evaluate(() => globalThis.changeSession({authorized:false,status:'signed-out',session:null,sessionGeneration:2}))
  assert.equal(await page.evaluate(() => globalThis.loads[0].input.signal.aborted), true)
  await page.evaluate(() => globalThis.finish(0, globalThis.ready("project-a", "thread-a")))
  assert.equal(await page.locator('[data-testid="shell"]').count(), 0)
  assert.equal(await page.evaluate(() => globalThis.loads.length), 1)
  assert.deepEqual(errors, [])
})
