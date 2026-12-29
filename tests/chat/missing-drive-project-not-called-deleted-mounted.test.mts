/**
 * The saved session named a project on a drive that was not connected. The
 * window waited, gave up on it and opened another one. A link to it (a
 * notification, a saved address) then said "The project was deleted", although
 * its folder is only away.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'

test('a project whose drive is not connected is not called deleted', async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{CodevalancheStudioClientBootstrap}from'@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
const f=window.fixture={params:new URLSearchParams(''),listeners:new Set(),homes:0,go(href){f.params=new URL(href,location.origin).searchParams;if(!f.params.size)f.homes++;for(const fn of f.listeners)fn()}};
const workspace=id=>({id,name:id,slug:id,rootDir:'/fixture/'+id,templateId:'general_code_project',brief:''});
window.fetch=async url=>{if(url==='/api/codevalanche/workspaces')return Response.json({ok:true,workspaces:[workspace('healthy')]});if(url.startsWith('/api/codevalanche-desktop/session-recovery'))return Response.json({ok:true,configured:true,plan:{session:{project:{workspaceId:'usb'},conversationId:null}}});const u=new URL(url,location.origin),wid=u.pathname.split('/')[4];if(wid==='usb')return Response.json({ok:false,error:'folder unavailable'},{status:409});if(u.pathname.endsWith('/conversations'))return Response.json({ok:true,conversations:[{id:'chat',title:'Chat',archived:false}]});if(u.pathname.endsWith('/conversation'))return Response.json({ok:true,slice:{selectedConversationId:u.searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:wid,entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[]}});return Response.json({ok:true,workspace:workspace(wid),studioModelPreference:null})};
const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));window.__ready=true;`,
    stubsBySpec: { 'next/navigation': `const React=require('react');const{AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');const router={push:href=>window.fixture.go(href),replace:href=>window.fixture.go(href),refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.useSearchParams=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.params);exports.notFound=()=>null;` },
    stubsByModule: {
      'app/studio/_components/CodevalancheStudioShell': `const React=require('react');exports.CodevalancheStudioShell=props=>{React.useEffect(()=>{if(!props.routePending)window.fixture.landed=window.fixture.params.toString()});return React.createElement('output',{'data-testid':'selection'},(props.selected?props.selected.workspace.name:'Empty')+' '+JSON.stringify(Object.values(props).filter(value=>value&&typeof value.key==='string'&&value.key.startsWith('studio.start.'))))};`,
      'lib/codevalanche/session/useCodevalancheSession': `const session={session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false};exports.useCodevalancheSession=()=>session;`,
      'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      'app/studio/_components/boot/CodevalancheStudioBootGate': `const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;`,
    } })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const shown = page.getByTestId('selection')
  await shown.filter({ hasText: 'healthy' }).waitFor({ timeout: 30_000 })
  // The person works in the other project; the address names it from now on.
  await page.evaluate(() => (window as any).fixture.go('/studio?workspaceId=healthy'))
  await page.waitForFunction(() => (window as any).fixture.landed === 'workspaceId=healthy')
  await page.evaluate(() => (window as any).fixture.go('/studio?workspaceId=usb'))
  await page.waitForFunction(() => (window as any).fixture.homes === 1, undefined, { timeout: 30_000 })
  await page.waitForFunction(() => (window as any).fixture.landed === '')
  assert.equal(await shown.textContent(), 'healthy []')
  assert.deepEqual(errors, [])
})
