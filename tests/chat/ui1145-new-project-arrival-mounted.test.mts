import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// ui-1145, item 1 (owner, 9 Nov 2026): "Create project" made the project and its
// Coordinator, then the window showed "The project could not be loaded" over
// the old project. This mounts the REAL desktop bootstrap (flight, loader,
// read-ahead, retry memo) over a fake native API, and replays exactly what the
// New project window's onCreated does: push the new project's link, then refresh.
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import {CodevalancheStudioBootGateProvider} from '@/app/studio/_components/boot/CodevalancheStudioBootGate';
import {StaticStudioBootstrapProvider} from '@/desktop/studio-static/components/StaticStudioBootstrapProvider';
import {announceCodevalancheStudioWorkspaceRemoved} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
globalThis.announceRemoved=announceCodevalancheStudioWorkspaceRemoved;
globalThis.requests=[];
globalThis.shellMounts=0;
globalThis.params=new URLSearchParams('workspaceId=cws_old&conversationId=cwc_old');
globalThis.sessionListeners=new Set();
globalThis.sessionState={session:{tenantId:'tenant-a',userId:'user-a'},authorized:true,status:'authenticated',sessionGeneration:1,isLoading:false,error:null,errorKind:null};
globalThis.projects=[{id:'cws_old',name:'Creator'}];
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
globalThis.fetch=async(url)=>{
  const path=String(url); globalThis.requests.push(path);
  if(globalThis.broken) return json({ok:false,error:'internal'},globalThis.broken);
  if(path==='/api/codevalanche/workspaces') return json({ok:true,workspaces:globalThis.projects});
  const match=/^\\/api\\/codevalanche\\/workspaces\\/([^/?]+)(.*)$/.exec(path);
  if(!match) return json({ok:false,error:'unknown'},404);
  const id=decodeURIComponent(match[1]), rest=match[2], project=globalThis.projects.find(p=>p.id===id);
  if(id==='cws_moved') return json(globalThis.folderAnswer.body,globalThis.folderAnswer.status);
  if(!project) return json({ok:false,error:'workspace_not_found'},404);
  if(id==='cws_new'&&(globalThis.settling??0)>0){globalThis.settling--;return json({ok:false,error:'workspace_busy'},409);}
  const conversationId=id==='cws_old'?'cwc_old':'cwc_coordinator';
  if(rest==='') return json({ok:true,workspace:{id,name:project.name,templateId:'general_code_project'},studioModelPreference:null});
  if(rest.startsWith('/conversations')) return json({ok:true,conversations:[{id:conversationId,title:'New conversation',archived:false,updatedAt:'2026-11-09T16:08:14.540Z'}]});
  if(rest.startsWith('/conversation?')) return json({ok:true,slice:{selectedConversationId:conversationId,selectedConversationArchived:false,conversationReport:{workspaceId:id,entries:[],promptPresets:[]},agentLoopHistory:[]},page:{total:0,olderRemaining:0}});
  return json({ok:false,error:'unknown'},404);
};
const root=createRoot(document.getElementById('root'));
const register={hold:()=>{},release:()=>{}};
globalThis.render=()=>flushSync(()=>root.render(<StaticStudioBootstrapProvider enabled><CodevalancheStudioBootGateProvider register={register}><CodevalancheStudioClientBootstrap parallelReads/></CodevalancheStudioBootGateProvider></StaticStudioBootstrapProvider>));
globalThis.route=search=>{globalThis.params=new URLSearchParams(search);globalThis.render();};
globalThis.render();
globalThis.__ready=true;
`

const fixture = () => buildCodevalancheChromiumBundle({
  entry,
  stubsBySpec: {
    "next/navigation": `
      const React=require('react');
      const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={
        push:href=>{const search=new URL(href,'http://127.0.0.1').search.slice(1);queueMicrotask(()=>globalThis.route(search));},
        replace:href=>globalThis.route(new URL(href,'http://127.0.0.1').search.slice(1)),
        refresh:()=>{},prefetch:()=>{},back:()=>{},forward:()=>{},
      };
      exports.useSearchParams=()=>globalThis.params;
      exports.useRouter=()=>React.useContext(AppRouterContext)||router;
      exports.notFound=()=>null;
    `,
  },
  stubsByModule: {
    "app/studio/_components/CodevalancheStudioShell": `
      const React=require('react');
      const {useRouter}=require('next/navigation');
      exports.CodevalancheStudioShell=props=>{
        React.useLayoutEffect(()=>{globalThis.shellMounts++;},[]);
        globalThis.shellRouter=useRouter();
        return React.createElement('output',{'data-testid':'shell'},props.selected ? props.selected.workspace.id+'/'+props.selected.selectedConversationId : props.missingIdentity ? 'missing:'+props.missingIdentity.kind : 'empty');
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

test("a project made in the New project window opens: push then refresh lands on its Coordinator, never on 'could not be loaded'", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
  await page.evaluate(() => {
    globalThis.projects.push({ id: 'cws_new', name: 'All in one' })
    // CodevalancheStudioConversationSidebar, New project onCreated: router.push(created.href); router.refresh()
    globalThis.shellRouter.push('/studio?workspaceId=cws_new&conversationId=cwc_coordinator')
    globalThis.shellRouter.refresh()
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_new/cwc_coordinator'
    || document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed'), undefined, { timeout: 10_000 })
  assert.equal(await page.evaluate(() => document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed')), false)
  assert.equal(await page.locator('output').textContent(), 'cws_new/cwc_coordinator')
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.deepEqual(errors, [])
})

// The new project's first answers can be a refusal while it is still being
// written (seen on 1.1.44: no retry for anything but 0/408/425/429/5xx).
test("a new project that is still settling is asked again, then opens; sign-in refusals still stop at once", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
  await page.evaluate(() => {
    globalThis.projects.push({ id: 'cws_new', name: 'All in one' })
    globalThis.settling = 3
    globalThis.shellRouter.push('/studio?workspaceId=cws_new&conversationId=cwc_coordinator')
    globalThis.shellRouter.refresh()
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_new/cwc_coordinator'
    || document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed'), undefined, { timeout: 15_000 })
  assert.equal(await page.evaluate(() => document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed')), false)
  assert.equal(await page.locator('output').textContent(), 'cws_new/cwc_coordinator')
  assert.equal(await page.evaluate(() => globalThis.settling), 0)
  assert.deepEqual(errors, [])
})

// With a goal, the Coordinator starts at once and the sidebar asks the window
// to refresh; reads during that start could fail. The conversation already on
// screen stays there; only a sign-in refusal still shows its message.
test("a refresh that fails while the Coordinator starts keeps the conversation on screen", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
  await page.evaluate(() => {
    globalThis.projects.push({ id: 'cws_new', name: 'All in one' })
    globalThis.shellRouter.push('/studio?workspaceId=cws_new&conversationId=cwc_coordinator')
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_new/cwc_coordinator')
  const before = await page.evaluate(() => globalThis.requests.length)
  await page.evaluate(() => { globalThis.broken = 500; globalThis.shellRouter.refresh() })
  await page.waitForFunction(n => globalThis.requests.length >= n + 5, before, { timeout: 15_000 })
  assert.equal(await page.evaluate(() => document.querySelector('[inert]')), null, "no cover while it asks again")
  await page.waitForTimeout(7000)
  assert.equal(await page.evaluate(() => document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed')), false)
  assert.equal(await page.locator('output').textContent(), 'cws_new/cwc_coordinator')
  assert.equal(await page.evaluate(() => document.querySelector('[inert]')), null, "the conversation is not covered")
  // PORNIRE-26n: the read is asked again about once a second inside the same ~18.5 s window, so the
  // asking ends when that window does; what must hold is that it ends.
  let settled = await page.evaluate(() => globalThis.requests.length)
  for (let waited = 0; waited < 20_000; waited += 1500) {
    await page.waitForTimeout(1500)
    const now = await page.evaluate(() => globalThis.requests.length)
    if (now === settled) break
    settled = now
  }
  await page.waitForTimeout(1000)
  assert.equal(await page.evaluate(() => globalThis.requests.length), settled, "it does not keep asking in a loop")
  await page.evaluate(() => { globalThis.broken = 401; globalThis.shellRouter.refresh() })
  await page.waitForFunction(() => document.getElementById('root')?.textContent?.includes('studio.bootstrap.accessFailed'), undefined, { timeout: 15_000 })
  assert.deepEqual(errors, [])
})

// ui-1145 (owner, 9 Nov 2026, after deleting a project): the Home tab showed
// "This project could not be found". A project that no longer exists sends the
// window Home (/studio, no project in the link; under the Home board it shows
// what /studio restores) by itself; one deleted in this window does so at once.
const shown = () => document.querySelector('output')?.textContent
test("a project deleted in this window goes Home at once, without asking again", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
  await page.evaluate(() => {
    globalThis.projects.push({ id: 'cws_gone', name: 'Test' })
    globalThis.shellRouter.push('/studio?workspaceId=cws_gone&conversationId=cwc_coordinator')
  })
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_gone/cwc_coordinator')
  const before = await page.evaluate(() => globalThis.requests.length)
  const started = Date.now()
  // codevalancheStudioSidebarProjectActions after DELETE: announce, then router.refresh().
  await page.evaluate(() => {
    globalThis.projects = globalThis.projects.filter((p: { id: string }) => p.id !== 'cws_gone')
    globalThis.announceRemoved('cws_gone')
    globalThis.shellRouter.refresh()
  })
  await page.waitForFunction(() => String(globalThis.params) === '' && /^(empty|cws_old\/cwc_old)$/u.test(document.querySelector('output')?.textContent ?? ''), undefined, { timeout: 4000 })
  assert.ok(Date.now() - started < 2000, `went Home in ${Date.now() - started} ms`)
  const asked = await page.evaluate(n => globalThis.requests.slice(n).filter((r: string) => r === '/api/codevalanche/workspaces').length, before)
  assert.ok(asked <= 2, `the project list was read ${asked} times`)
  assert.equal(await page.evaluate(() => document.getElementById('root')?.textContent?.includes('studio.bootstrap.readFailed')), false)
  assert.deepEqual(errors, [])
})

test("an old link to a project that no longer exists goes Home; a missing conversation still says so", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
  await page.evaluate(() => globalThis.shellRouter.push('/studio?workspaceId=cws_unknown&conversationId=cwc_x'))
  await page.waitForFunction(() => String(globalThis.params) === '' && /^(empty|cws_old\/cwc_old)$/u.test(document.querySelector('output')?.textContent ?? ''), undefined, { timeout: 15_000 })
  assert.notEqual(await page.evaluate(shown), 'missing:workspace')
  await page.evaluate(() => globalThis.shellRouter.push('/studio?workspaceId=cws_old&conversationId=cwc_nope'))
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'missing:conversation', undefined, { timeout: 15_000 })
  assert.equal(await page.evaluate(() => globalThis.params.get('workspaceId')), 'cws_old')
  assert.deepEqual(errors, [])
})

// 23 Dec 2026, in the built app: choosing a project whose folder had been replaced waited about 8 s,
// then opened the project before it, with no word about why.
test("a project whose folder was moved or replaced says so at once and stays chosen", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  // The engine's own answers, whole: `http_flow.rs` proves that these are what it sends for a moved and a replaced folder.
  const answers = JSON.parse(readFileSync(new URL("../fixtures/project-folder-refusals.json", import.meta.url), "utf8"))
  for (const code of ["folder_replaced", "folder_unavailable"]) {
    await page.evaluate(() => globalThis.route('workspaceId=cws_old&conversationId=cwc_old'))
    await page.waitForFunction(() => document.querySelector('output')?.textContent === 'cws_old/cwc_old')
    await page.evaluate(answer => {
      globalThis.folderAnswer = answer
      globalThis.shellRouter.push('/studio?workspaceId=cws_moved&conversationId=cwc_x')
    }, answers[code])
    await page.waitForFunction(() => document.querySelector('output')?.textContent === 'missing:workspace', undefined, { timeout: 3000 })
    assert.equal(await page.evaluate(() => globalThis.params.get('workspaceId')), 'cws_moved')
  }
  assert.deepEqual(errors, [])
})
