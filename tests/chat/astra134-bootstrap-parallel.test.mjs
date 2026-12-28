import assert from 'node:assert/strict'
import test from 'node:test'
import { loadCodevalancheStudioBootstrap as load } from '../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts'

const subject = { tenantId: 'tenant-a', userId: 'user-a' }
const workspace = { id: 'kept', name: 'Kept', slug: 'kept', templateId: 'general_code_project', brief: '', rootDir: '/projects/kept' }
const conversations = [{ id: 'recent', workspaceId: 'kept', title: 'Recent' }, { id: 'saved', workspaceId: 'kept', title: 'Saved' }, { id: 'archive', workspaceId: 'kept', title: 'Archive', archived: true }]
const report = { workspaceId: 'kept', workspaceName: 'Kept', templateId: 'general_code_project', readinessStatus: 'ready', entries: [{ id: 'answer', kind: 'agent', body: 'Kept answer', createdAt: '2026-10-28T00:00:00.000Z' }], entryTotal: 101, promptPresets: [], generatedAt: '2026-10-28T00:00:00.000Z' }
function fixture(blocked) {
  const requests = []
  const observers = new Set()
  let release
  const barrier = new Promise(resolve => { release = resolve })
  const fetcher = async (url, init) => {
    requests.push(url)
    for (const observe of observers) observe(url)
    if (url === blocked) await barrier
    init.signal?.throwIfAborted()
    const pathname = new URL(url, 'http://studio.test').pathname
    if (pathname.endsWith('/auth/session')) return Response.json({ ok: true, session: subject })
    if (pathname.endsWith('/session-recovery')) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: 'kept' }, conversationId: 'saved' } } })
    // The server knows nothing under a project it does not have: record, list and transcript are all refused.
    if (pathname.startsWith('/api/codevalanche/workspaces/missing')) return Response.json({ ok: false, error: 'workspace_not_found' }, { status: 404 })
    if (pathname.endsWith('/workspaces')) return Response.json({ ok: true, workspaces: [workspace] })
    if (pathname.endsWith('/conversations')) return Response.json({ ok: true, conversations })
    if (pathname.endsWith('/conversation') && url.includes('conversationId=missing')) return Response.json({ ok: false, error: 'conversation_not_found' }, { status: 404 })
    if (pathname.endsWith('/conversation')) return Response.json({ ok: true, revision: 'r1', slice: { selectedConversationId: new URL(url, 'http://studio.test').searchParams.get('conversationId'), selectedConversationArchived: false, conversationReport: report, agentLoopHistory: [], startProvenance: null }, page: { total: 101, olderRemaining: 21 } })
    return Response.json({ ok: true, workspace, studioModelPreference: null })
  }
  const waitForRequest = match => {
    if (requests.some(match)) return Promise.resolve()
    return new Promise(resolve => {
      const observe = url => {
        if (!match(url)) return
        observers.delete(observe)
        resolve()
      }
      observers.add(observe)
    })
  }
  return { fetcher, requests, release, waitForRequest }
}
const input = (api, search = '', parallelReads = true) => ({ searchParams: new URLSearchParams(search), subject, fetcher: api.fetcher, parallelReads, now: () => '2026-10-28T00:00:00.000Z' })

test('restore request starts while the workspace list is still pending, without publishing a fallback', async () => {
  const api = fixture('/api/codevalanche/workspaces')
  let settled = false
  const result = load(input(api)).finally(() => { settled = true })
  try {
    await api.waitForRequest(url => url === '/api/codevalanche-desktop/session-recovery?scope=selection')
    assert.equal(settled, false)
    assert.ok(api.requests.includes('/api/codevalanche-desktop/session-recovery?scope=selection'), 'recovery must overlap the workspace list')
  } finally { api.release(); await result }
  assert.equal((await result).props.selected.selectedConversationId, 'saved')
})

test('history starts after conversation validation while the independent manifest is still pending', async () => {
  const api = fixture('/api/codevalanche/workspaces/kept')
  const result = load(input(api))
  try {
    await api.waitForRequest(url => url.includes('/conversation?slice=1&conversationId=saved&limit=80'))
    assert.ok(api.requests.some(url => url.includes('/conversation?slice=1&conversationId=saved&limit=80')), 'history must not wait for the manifest')
  } finally { api.release(); await result }
  assert.equal((await result).props.selected.conversationReport.entryTotal, 101)
})

// A link that names its project and conversation reads both together with the project list, before
// either is known to exist. These are the only reads the rollback waterfall does not make.
const earlyReads = {
  'workspaceId=missing': ['/api/codevalanche/workspaces/missing/conversations?archived=include'],
  'workspaceId=kept&conversationId=missing': ['/api/codevalanche/workspaces/kept/conversation?slice=1&conversationId=missing&limit=80'],
}

test('parallel and rollback loaders preserve complete props and route decisions', async () => {
  for (const search of ['', 'workspaceId=kept', 'workspaceId=kept&conversationId=saved', 'workspaceId=kept&conversationId=archive', 'workspaceId=kept&conversationId=draft-new&projectScoped=1', 'workspaceId=missing', 'workspaceId=kept&conversationId=missing', 'conversationId=recent', 'tab=unknown']) {
    const oldApi = fixture(); const newApi = fixture()
    const before = await load(input(oldApi, search, false))
    const after = await load(input(newApi, search, true))
    assert.deepEqual(after, before, search)
    assert.deepEqual([...newApi.requests].sort(), [...oldApi.requests, ...earlyReads[search] ?? []].sort(), search)
  }
})

test('rollback keeps the original list then recovery waterfall', async () => {
  const api = fixture('/api/codevalanche/workspaces')
  const result = load(input(api, '', false))
  try { await api.waitForRequest(url => url === '/api/codevalanche/workspaces'); assert.deepEqual(api.requests, ['/api/codevalanche/workspaces']) }
  finally { api.release(); await result }
})

test('an aborted parallel restore publishes nothing and starts no workspace detail reads', async () => {
  const api = fixture('/api/codevalanche/workspaces')
  const controller = new AbortController()
  const result = load({ ...input(api), signal: controller.signal })
  await api.waitForRequest(url => url === '/api/codevalanche/workspaces')
  controller.abort(); api.release()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(api.requests.some(url => url.startsWith('/api/codevalanche/workspaces/')), false)
})

test('the browser fetch keeps its own receiver when the read-ahead calls it', async () => {
  // Window.fetch throws "Illegal invocation" when called as a method of any
  // other object; the integrated Studio showed its recovery screen on every open.
  const api = fixture(null)
  const browserFetch = function (url, init) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
    return api.fetcher(url, init)
  }
  const result = await load({ ...input(api, 'workspaceId=kept&conversationId=saved'), fetcher: browserFetch })
  assert.equal(result.kind, 'ready')
  assert.equal(result.props.selected.selectedConversationId, 'saved')
})
