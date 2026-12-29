import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

const identity = (tenantId = 'a') => ({ ok: true, session: { tenantId, userId: 'user', displayName: null, email: null, avatarUrl: null, authProvider: 'local', identitySource: 'local', entitlementsSource: 'local', sourceVersion: null, globalRoles: [], projectRoles: {}, apps: [], requestId: 'r', identityAdapter: 'local', enterpriseRequired: false } })
const preferences = { ok: true, studioUiState: { schemaVersion: 1, tenantId: 'a', userId: 'user', rendererPreferences: { theme: 'dark' }, updatedAt: '2026-10-28T00:00:00.000Z' } }
const entry = (enabled: boolean, restore: boolean, deny = false) => `
if(${deny}) Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new DOMException('denied','SecurityError')}});
import React from 'react';
import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
window.afterPreferenceWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
import {createRoot} from 'react-dom/client';
import {StaticStudioBootstrapProvider} from '@/desktop/studio-static/components/StaticStudioBootstrapProvider';
import {StaticStudioRendererPreferencesGate} from '@/desktop/studio-static/components/StaticStudioRendererPreferencesGate';
import {ThemeProvider} from '@/lib/theme-provider';
import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
import {refreshCodevalancheSession} from '@/lib/codevalanche/session/useCodevalancheSession';
window.requests=[];window.refresh=refreshCodevalancheSession;
window.fetch=(url,options={})=>url==='/api/codevalanche-desktop/settings' ? Promise.resolve(Response.json({ok:false},{status:503})) : new Promise(resolve=>{const row={url,options,resolve,done:false};window.requests.push(row);if(url==='/api/codevalanche/auth/session'&&window.autoSession){row.done=true;resolve(Response.json(window.autoSession))}});
window.finish=(url,payload,status=200)=>{if(url==='/api/codevalanche/auth/session'){window.autoSession=payload;for(const row of window.requests.filter(row=>row.url===url&&!row.done)){row.done=true;row.resolve(Response.json(payload,{status}))}return;}const row=window.requests.find(row=>row.url===url&&!row.done);if(!row)throw Error('Missing '+url);row.done=true;row.resolve(Response.json(payload,{status}));};
window.bridgeListeners=new Set();window.bridgeFrame={phase:'restoring'};
if(${restore}) window.codevalancheDesktop={accountAuth:{getState:()=>Promise.resolve({ok:true,state:window.bridgeFrame}),onState:listener=>{window.bridgeListeners.add(listener);return()=>window.bridgeListeners.delete(listener)}}};
window.finishRestore=()=>{window.bridgeFrame={phase:'success'};for(const fn of window.bridgeListeners)fn(window.bridgeFrame)};
createRoot(document.getElementById('root')).render(<StaticStudioBootstrapProvider enabled={${enabled}}><StaticStudioRendererPreferencesGate><ThemeProvider><CodevalancheStudioClientBootstrap parallelReads={${enabled}} /></ThemeProvider></StaticStudioRendererPreferencesGate></StaticStudioBootstrapProvider>);
window.__ready=true;
`
async function mount(t: test.TestContext, enabled = true, restore = false, deny = false) {
  const bundle = await buildCodevalancheChromiumBundle({ entry: entry(enabled, restore, deny), stubsBySpec: {
    'next/navigation': `const router={replace:()=>{}};exports.useSearchParams=()=>new URLSearchParams('');exports.useRouter=()=>router;exports.notFound=()=>null;`,
  }, stubsByModule: {
    'app/studio/_components/CodevalancheStudioShell': `const React=require('react');const {useTheme}=require('@/lib/theme-provider');exports.CodevalancheStudioShell=props=>React.createElement('output',{'data-tenant':props.composerDraftStorageSubject.tenantId},props.selected.selectedConversationId+' '+useTheme().theme);`,
  } })
  const result = await openCodevalancheChromiumBundle(t, bundle)
  result.page.setDefaultTimeout(3000)
  return result
}
// The whole slice the engine writes for the restored conversation, still empty.
const savedSlice = {
  selectedConversationId: 'saved', selectedConversationArchived: false, agentLoopHistory: [],
  conversationReport: { workspaceId: 'kept', entries: [], entryTotal: 0, promptPresets: [] },
}
const sessionUrl = '/api/codevalanche/auth/session'
const prefsUrl = '/api/codevalanche/studio-ui-state'
const listUrl = '/api/codevalanche/workspaces'
const recoveryUrl = '/api/codevalanche-desktop/session-recovery?scope=selection'
async function finishSelection(page: any) {
  const workspace = { id: 'kept', name: 'Kept', slug: 'kept', templateId: 'general_code_project', rootDir: '/projects/kept', brief: '' }
  await page.waitForFunction(url => window.requests.some(row => row.url === url), recoveryUrl)
  await page.evaluate(({ listUrl, recoveryUrl, workspace }) => {
    window.finish(listUrl, { ok: true, workspaces: [workspace] })
    window.finish(recoveryUrl, { ok: true, configured: true, plan: { session: { project: { workspaceId: 'kept' }, conversationId: 'saved' } } })
  }, { listUrl, recoveryUrl, workspace })
  await page.waitForFunction(() => window.requests.some(row => row.url.endsWith('/conversations?archived=include')))
  await page.evaluate(workspace => {
    window.finish('/api/codevalanche/workspaces/kept', { ok: true, workspace, studioModelPreference: null })
    window.finish('/api/codevalanche/workspaces/kept/conversations?archived=include', { ok: true, conversations: [{ id: 'saved', workspaceId: 'kept', title: 'Saved' }] })
  }, workspace)
  await page.waitForFunction(() => window.requests.some(row => row.url.includes('/conversation?slice')))
  await page.evaluate(slice => window.finish('/api/codevalanche/workspaces/kept/conversation?slice=1&conversationId=saved&limit=80', { ok: true, slice }), savedSlice)
}

test('selection loads behind the preference cover and is consumed without duplicate reads', async t => {
  const { page, errors } = await mount(t)
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/auth/session'))
  await page.evaluate(({ sessionUrl, payload }) => window.finish(sessionUrl, payload), { sessionUrl, payload: identity() })
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/studio-ui-state'))
  await page.waitForFunction(url => window.requests.some(row => row.url === url), listUrl)
  assert.equal(await page.evaluate(url => window.requests.some(row => row.url === url), listUrl), true, 'selection must start before preferences finish')
  assert.equal(await page.locator('output').count(), 0)
  await finishSelection(page)
  assert.equal(await page.locator('output').count(), 0, 'prepared data cannot reveal unseeded appearance')
  await page.evaluate(({ prefsUrl, preferences }) => window.finish(prefsUrl, preferences), { prefsUrl, preferences })
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'saved dark')
  assert.equal(await page.evaluate(url => window.requests.filter(row => row.url === url).length, listUrl), 1)
  assert.deepEqual(errors, [])
})

test('disabled preparation keeps today’s preferences then selection order', async t => {
  const { page, errors } = await mount(t, false)
  await page.waitForFunction(() => window.requests.length > 0)
  await page.evaluate(({ sessionUrl, payload }) => window.finish(sessionUrl, payload), { sessionUrl, payload: identity() })
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/studio-ui-state'))
  assert.equal(await page.evaluate(url => window.requests.some(row => row.url === url), listUrl), false)
  await page.evaluate(({ prefsUrl, preferences }) => window.finish(prefsUrl, preferences), { prefsUrl, preferences })
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/workspaces'))
  // Legacy recovery deliberately starts only after the list.
  await page.evaluate(url => window.finish(url, { ok: true, workspaces: [{ id: 'kept', name: 'Kept' }] }), listUrl)
  await page.waitForFunction(url => window.requests.some(row => row.url === url), recoveryUrl)
  await page.evaluate(url => window.finish(url, { ok: true, configured: false }), recoveryUrl)
  await page.waitForFunction(() => window.requests.some(row => row.url.endsWith('/conversations?archived=include')))
  await page.evaluate(() => {
    window.finish('/api/codevalanche/workspaces/kept', { ok: true, workspace: { id: 'kept', name: 'Kept', templateId: 'general_code_project', brief: '' }, studioModelPreference: null })
    window.finish('/api/codevalanche/workspaces/kept/conversations?archived=include', { ok: true, conversations: [{ id: 'saved', workspaceId: 'kept', title: 'Saved' }] })
  })
  await page.waitForFunction(() => window.requests.some(row => row.url.includes('/conversation?slice')))
  await page.evaluate(slice => window.finish('/api/codevalanche/workspaces/kept/conversation?slice=1&conversationId=saved&limit=80', { ok: true, slice }), savedSlice)
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'saved dark')
  assert.deepEqual(errors, [])
})

test('native restore and canonical session verification precede every prepared account read', async t => {
  const { page, errors } = await mount(t, true, true)
  await page.waitForFunction(() => window.requests.length > 0)
  await page.evaluate(({ sessionUrl, payload }) => window.finish(sessionUrl, payload), { sessionUrl, payload: identity() })
  await page.evaluate(() => (window as any).afterPreferenceWork())
  assert.equal(await page.evaluate(url => window.requests.some(row => row.url === url), listUrl), false)
  await page.evaluate(() => { window.autoSession = null; window.finishRestore() })
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/auth/session' && !row.done))
  assert.equal(await page.evaluate(url => window.requests.some(row => row.url === url), listUrl), false)
  // A success event can cause both the store and preference verifier to refresh.
  for (let i = 0; i < 5; i++) {
    await page.evaluate(({ sessionUrl, payload }) => { for (const row of window.requests.filter(row => row.url === sessionUrl && !row.done)) { row.done = true; row.resolve(Response.json(payload)) } }, { sessionUrl, payload: identity() })
    await page.waitForFunction(({ sessionUrl, listUrl }) => window.requests.some(row => row.url === listUrl || (row.url === sessionUrl && !row.done)), { sessionUrl, listUrl })
    if (await page.evaluate(url => window.requests.some(row => row.url === url), listUrl)) break
  }
  assert.equal(await page.evaluate(url => window.requests.some(row => row.url === url), listUrl), true)
  assert.equal(await page.locator('output').count(), 0)
  assert.deepEqual(errors, [])
})

test('a window that refuses its storage still opens the Studio with the ordinary defaults', async t => {
  const { page } = await mount(t, false, false, true)
  await page.waitForFunction(() => window.requests.length > 0)
  await page.evaluate(({ sessionUrl, payload }) => window.finish(sessionUrl, payload), { sessionUrl, payload: identity() })
  await page.waitForFunction(() => window.requests.some(row => row.url === '/api/codevalanche/studio-ui-state'))
  await page.evaluate(({ prefsUrl, preferences }) => window.finish(prefsUrl, preferences), { prefsUrl, preferences })
  // The preference cover lifts: selection starts only once the gate is ready.
  await page.waitForFunction(url => window.requests.some(row => row.url === url), listUrl)
})
