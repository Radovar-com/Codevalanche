/**
 * The saved session named a project whose conversation list the server could
 * not read (a file damaged by a power cut). Every start showed "The project
 * could not be loaded" over the whole window, with only Try again: no other
 * project and no window buttons. The failure now offers Projects, which opens
 * the window without that project.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'

const fixture = (search: string) => buildCodevalancheChromiumBundle({ entry: `
import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{CodevalancheStudioClientBootstrap}from'@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import{useCodevalancheStudioHomeBoards}from'@/app/studio/_components/codevalancheStudioHomeBoardsStore';
const f=window.fixture={params:new URLSearchParams('${search}'),listeners:new Set(),go(href){f.params=new URL(href,location.origin).searchParams;for(const fn of f.listeners)fn()}};
const workspace=id=>({id,name:id,slug:id,rootDir:'/fixture/'+id,templateId:'general_code_project',brief:''});
window.fetch=async url=>{if(url==='/api/codevalanche/workspaces')return Response.json({ok:true,workspaces:[workspace('damaged'),workspace('healthy')]});if(url.startsWith('/api/codevalanche-desktop/session-recovery'))return Response.json({ok:true,configured:true,plan:{session:{project:{workspaceId:'damaged'},conversationId:null}}});const u=new URL(url,location.origin),wid=u.pathname.split('/')[4];if(u.pathname.endsWith('/conversations'))return wid==='damaged'?Response.json({ok:false,error:'expected value at line 1 column 1'},{status:500}):Response.json({ok:true,conversations:[{id:'chat',title:'Chat',archived:false}]});if(u.pathname.endsWith('/conversation'))return Response.json({ok:true,slice:{selectedConversationId:u.searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:wid,entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[]}});return Response.json({ok:true,workspace:workspace(wid),studioModelPreference:null})};
const Board=()=><i data-testid="board">{useCodevalancheStudioHomeBoards().board}</i>;
const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<><Board/><CodevalancheStudioClientBootstrap parallelReads/></>));window.__ready=true;`,
  stubsBySpec: { 'next/navigation': `const React=require('react');const{AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');const router={push:href=>window.fixture.go(href),replace:href=>window.fixture.go(href),refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.useSearchParams=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.params);exports.notFound=()=>null;` },
  stubsByModule: {
    'app/studio/_components/CodevalancheStudioShell': `const React=require('react');exports.CodevalancheStudioShell=props=>React.createElement('output',{'data-testid':'selection'},props.selected?props.selected.workspace.name:'Empty');`,
    'lib/codevalanche/session/useCodevalancheSession': `const session={session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false};exports.useCodevalancheSession=()=>session;`,
    'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    'app/studio/_components/boot/CodevalancheStudioBootGate': `const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;`,
  } })

for (const [name, search] of [['at start', ''], ['from its own link', 'workspaceId=damaged']] as const) {
  test(`a project that cannot be read leaves the other projects reachable: ${name}`, async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture(search))
    const alert = page.getByRole('alert')
    await alert.waitFor({ timeout: 60_000 })
    assert.equal(await page.locator('[data-codevalanche-window-cover]').count(), 1, 'the window buttons stay on screen')
    await alert.getByRole('button', { name: 'Projects' }).click({ timeout: 3_000 })
    await page.getByTestId('selection').filter({ hasText: 'healthy' }).waitFor({ timeout: 10_000 })
    assert.equal(await page.getByTestId('board').textContent(), 'projects')
    assert.equal(await alert.count(), 0)
    assert.deepEqual(errors, [])
  })
}

test('a project that cannot be read, opened from another one, gives that one back', async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture('workspaceId=healthy'))
  await page.getByTestId('selection').filter({ hasText: 'healthy' }).waitFor({ timeout: 10_000 })
  await page.evaluate(() => (window as any).fixture.go('/studio?workspaceId=damaged'))
  await page.getByRole('alert').getByRole('button', { name: 'Projects' }).click({ timeout: 60_000 })
  await page.getByRole('alert').waitFor({ state: 'detached', timeout: 5_000 })
  assert.equal(await page.evaluate(() => (window as any).fixture.params.get('workspaceId')), 'healthy')
  assert.equal(await page.getByTestId('board').textContent(), 'projects')
  assert.deepEqual(errors, [])
})
