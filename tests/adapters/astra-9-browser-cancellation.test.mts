import assert from 'node:assert/strict'
import test from 'node:test'
import {
  openCodevalancheEmbeddedBrowserPage,
  serveCodevalancheEmbeddedBrowserConversationCommand,
  followCodevalancheEmbeddedBrowserTabMove,
} from '../../app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts'

const cancelled = { ok: false, error: 'embedded_browser_run_cancelled' }

test('an already cancelled open never creates a browser tab', async () => {
  let opens = 0
  const answer = await openCodevalancheEmbeddedBrowserPage({
    workspaceId: 'workspace', url: 'https://example.test',
    signal: AbortSignal.abort(), tabEvents: undefined,
    agent: async () => { throw new Error('unexpected agent call') },
    openPage: async () => { opens++; return { tabId: 'tab' } },
  })
  assert.equal(opens, 0)
  assert.deepEqual(answer, cancelled)
})

test('cancellation during tab restoration prevents the queued click', async () => {
  const controller = new AbortController()
  let acts = 0
  const answer = await serveCodevalancheEmbeddedBrowserConversationCommand({
    workspaceId: 'workspace', request: { action: 'click', tabId: 'tab', selector: '#submit' },
    tabs: {
      owner: 'conversation', openHidden: async () => null, letGo: () => [],
      ensureLive: async () => { controller.abort(); return true },
    },
    signal: controller.signal, tabEvents: undefined, openPage: undefined,
    agent: async () => { acts++; return { ok: true } },
  })
  assert.equal(acts, 0)
  assert.deepEqual(answer, cancelled)
})

test('an already cancelled navigation never invokes the native action', async () => {
  let acts = 0
  const answer = await followCodevalancheEmbeddedBrowserTabMove({
    workspaceId: 'workspace', request: { action: 'navigate', tabId: 'tab', url: 'https://example.test' },
    signal: AbortSignal.abort(), tabEvents: undefined,
    agent: async () => { throw new Error('unexpected list') },
    act: async () => { acts++; return { ok: true } },
  })
  assert.equal(acts, 0)
  assert.deepEqual(answer, cancelled)
})

test('an active conversation command still preserves trusted ownership', async () => {
  const calls: unknown[] = []
  const answer = await serveCodevalancheEmbeddedBrowserConversationCommand({
    workspaceId: 'workspace', request: { action: 'click', tabId: 'tab', selector: '#submit' },
    tabs: { owner: 'conversation', openHidden: async () => null, letGo: () => [], ensureLive: async () => true },
    signal: new AbortController().signal, tabEvents: undefined, openPage: undefined,
    agent: async (request) => { calls.push(request); return { ok: true } },
  })
  assert.deepEqual(answer, { ok: true })
  assert.deepEqual(calls, [{ action: 'click', tabId: 'tab', selector: '#submit', workspaceId: 'workspace', owner: 'conversation' }])
})

test('cancellation during retry restoration prevents repeating a native click', async () => {
  const controller = new AbortController()
  let acts = 0
  let restorations = 0
  const answer = await serveCodevalancheEmbeddedBrowserConversationCommand({
    workspaceId: 'workspace', request: { action: 'click', tabId: 'tab', selector: '#submit' },
    tabs: {
      owner: 'conversation', openHidden: async () => null, letGo: () => [],
      ensureLive: async () => { if (++restorations === 2) controller.abort(); return true },
    },
    signal: controller.signal, tabEvents: undefined, openPage: undefined,
    agent: async () => { acts++; return { ok: false, error: 'user_browser_tab_not_found' } },
  })
  assert.equal(restorations, 2)
  assert.equal(acts, 1)
  assert.deepEqual(answer, cancelled)
})

// Owner incident 12 Nov 2026 ("Fonctionnaient"): every browser_open of the same
// preview opened one more tab. A conversation tab already on that page loads it again.
const conversationTabs = (opened: string[]) => ({
  owner: 'conversation', letGo: () => [], ensureLive: async () => true,
  openHidden: async (url: string) => { opened.push(url); return { tabId: 'new-tab' } },
})

test('browser_open on a page a conversation tab already shows loads it again in that tab', async () => {
  const opened: string[] = []
  const calls: Record<string, unknown>[] = []
  const answer = await serveCodevalancheEmbeddedBrowserConversationCommand({
    workspaceId: 'workspace', request: { action: 'open', url: 'http://127.0.0.1:3400/#top' },
    tabs: conversationTabs(opened), hidden: true, signal: new AbortController().signal, tabEvents: undefined,
    openPage: async (url) => { opened.push(url); return { tabId: 'new-tab' } },
    agent: async (request) => {
      calls.push(request as Record<string, unknown>)
      if (request.action === 'list') return { ok: true, result: { tabs: [
        { tabId: 'other', url: 'http://127.0.0.1:3400/other' },
        { tabId: 'preview', url: 'http://127.0.0.1:3400/', title: 'App' },
      ] } }
      return { ok: true, result: { moved: true } }
    },
  })
  assert.deepEqual(opened, [], 'no new tab')
  const navigate = calls.find((call) => call.action === 'navigate')
  assert.deepEqual(navigate, { action: 'navigate', tabId: 'preview', url: 'http://127.0.0.1:3400/#top',
    expectedUrl: 'http://127.0.0.1:3400/', workspaceId: 'workspace', owner: 'conversation' })
  assert.equal(answer.ok, true)
  assert.equal(answer.result?.tabId, 'preview')
  assert.equal(answer.result?.reused, true)
})

test('browser_open still opens a new tab for another page, a tab off screen, or a tab that went away', async () => {
  for (const [hidden, tabs, navigateAnswer] of [
    [true, [{ tabId: 'a', url: 'http://127.0.0.1:3400/other' }], { ok: true }],
    [false, [{ tabId: 'a', url: 'http://127.0.0.1:3400/', visible: false }], { ok: true }],
    [true, [{ tabId: 'a', url: 'http://127.0.0.1:3400/' }], { ok: false, error: 'user_browser_tab_not_found' }],
  ] as const) {
    const opened: string[] = []
    let navigations = 0
    await serveCodevalancheEmbeddedBrowserConversationCommand({
      workspaceId: 'workspace', request: { action: 'open', url: 'http://127.0.0.1:3400/' },
      tabs: conversationTabs(opened), ...(hidden ? { hidden: true } : {}), signal: new AbortController().signal, tabEvents: undefined,
      openPage: async (url) => { opened.push(url); return null },
      agent: async (request) => {
        if (request.action === 'list') return { ok: true, result: { tabs } }
        navigations++
        return navigateAnswer
      },
    })
    assert.deepEqual(opened, ['http://127.0.0.1:3400/'], JSON.stringify(tabs))
    assert.equal(navigations, navigateAnswer.ok ? 0 : 1)
  }
})
