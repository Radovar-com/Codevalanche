/**
 * 23 Nov 2026 (retest 1.1.73.6, Maintainer's own profile): a project was deleted
 * while the saved session still named it. Every start then asked for it, showed
 * "Retrying" and went Home, which asked for the same saved project again: a
 * blank window on every version until the saved session was moved aside.
 * The window now waits the usual short while, forgets that project and opens
 * without it; a project deleted in this window is skipped at once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import { loadCodevalancheStudioBootstrap } from '../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts'

const fixture = () => buildCodevalancheChromiumBundle({ entry: `
import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';import{CodevalancheStudioClientBootstrap}from'@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
window.fixture={reads:[],replacements:[],session:{session:{tenantId:'tenant',userId:'user'},authorized:true,sessionGeneration:1,isLoading:false},listeners:new Set(),params:new URLSearchParams('')};const f=window.fixture;
const workspace=id=>({id,name:'Kept project',slug:id,rootDir:'/fixture/'+id,templateId:'general_code_project',brief:''});const response=body=>Response.json(body);
window.fetch=async(url,init)=>{f.reads.push(url);if(url==='/api/codevalanche/workspaces')return response({ok:true,workspaces:[workspace('kept-project')]});if(url.startsWith('/api/codevalanche-desktop/session-recovery'))return response({ok:true,configured:true,plan:{session:{project:{workspaceId:'deleted-project'},conversationId:'deleted-chat'}}});const u=new URL(url,location.origin),wid=u.pathname.split('/')[4];if(wid==='deleted-project')return Response.json({ok:false,error:'workspace_not_found'},{status:404});if(u.pathname.endsWith('/conversations'))return response({ok:true,conversations:[{id:'kept-chat',title:'Kept chat',archived:false}]});if(u.pathname.endsWith('/conversation'))return response({ok:true,slice:{selectedConversationId:u.searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:wid,entries:[],promptPresets:[],entryTotal:0},agentLoopHistory:[],startProvenance:null}});return response({ok:true,workspace:workspace(wid),studioModelPreference:null})};
const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));window.__ready=true;`,
  stubsBySpec: { 'next/navigation': `const React=require('react');const{AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');const router={push:()=>{},replace:href=>window.fixture.replacements.push(href),refresh:()=>{},back:()=>{},forward:()=>{},prefetch:()=>{}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.useSearchParams=()=>window.fixture.params;exports.notFound=()=>null;` },
  stubsByModule: {
    'app/studio/_components/CodevalancheStudioShell': `const React=require('react');exports.CodevalancheStudioShell=props=>React.createElement('output',{'data-testid':'selection'},props.missingIdentity?'Missing requested selection':props.selected?props.selected.workspace.name+':'+props.selected.selectedConversationId:'Empty');`,
    'lib/codevalanche/session/useCodevalancheSession': `const React=require('react');exports.useCodevalancheSession=()=>React.useSyncExternalStore(fn=>{window.fixture.listeners.add(fn);return()=>window.fixture.listeners.delete(fn)},()=>window.fixture.session,()=>window.fixture.session);`,
    'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    'app/studio/_components/boot/CodevalancheStudioBootGate': `const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;`,
  } })

test('a start whose saved session names a deleted project opens the remaining project instead of a blank window', async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.getByTestId('selection').filter({ hasText: 'Kept project:kept-chat' }).waitFor({ timeout: 20_000 })
  // It never went Home (which asked for the same saved project again).
  assert.deepEqual(await page.evaluate(() => (window as any).fixture.replacements), [])
  assert.equal(await page.getByRole('alert').count(), 0)
  assert.deepEqual(errors, [])
})

test('the loader skips a saved project already known to be gone, and still waits for an unknown one', async () => {
  const { forgetCodevalancheStudioMissingWorkspace } = await import('../../app/studio/_components/codevalancheStudioProjectTabsStore.ts')
  const fetcher = async (url: string) => {
    if (url === '/api/codevalanche/workspaces') return Response.json({ ok: true, workspaces: [{ id: 'kept', name: 'Kept', slug: 'kept' }] })
    if (url.includes('session-recovery')) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: 'gone' }, conversationId: 'c' } } })
    if (url.includes('/conversations?')) return Response.json({ ok: true, conversations: [{ id: 'kept-chat', title: 'Kept chat', archived: false }] })
    if (url.includes('/conversation?')) return Response.json({ ok: true, slice: { selectedConversationId: 'kept-chat', selectedConversationArchived: false, conversationReport: { workspaceId: 'kept', entries: [], promptPresets: [], entryTotal: 0 }, agentLoopHistory: [], startProvenance: null } })
    return Response.json({ ok: true, workspace: { id: 'kept', name: 'Kept', rootDir: '/kept', templateId: 'general_code_project', brief: '' }, studioModelPreference: null })
  }
  const load = () => loadCodevalancheStudioBootstrap({ searchParams: new URLSearchParams(''), subject: { tenantId: 't', userId: 'u' }, fetcher })
  const before = await load()
  assert.equal(before.kind, 'ready')
  if (before.kind === 'ready') assert.deepEqual(before.props.missingIdentity, { kind: 'workspace', id: 'gone' }, 'an unknown project still gets its short wait')
  // The window-only memory needs a window, as in the app.
  ;(globalThis as any).window ??= globalThis
  forgetCodevalancheStudioMissingWorkspace('gone')
  const after = await load()
  assert.equal(after.kind, 'ready')
  if (after.kind === 'ready') {
    assert.equal(after.props.missingIdentity, null)
    assert.equal(after.props.selected?.workspace.id, 'kept')
  }
})
