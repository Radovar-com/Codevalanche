import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { codevalancheTauriInternalsStub } from '../../desktop/src-tauri/tests/tauri_internals_stub.mjs'

const sourceRoot = new URL('../../desktop/src-tauri/src/', import.meta.url)
const read = path => readFileSync(new URL(path, sourceRoot), 'utf8')

function webview(reply) {
  const calls = []
  const window = codevalancheTauriInternalsStub({
    invoke: (command, args) => {
      calls.push({ command, args: structuredClone(args) })
      return Promise.resolve(reply)
    },
  })
  return { calls, window }
}

function loadBridge(reply) {
  const { calls, window } = webview(reply)
  const source = read('desktop-host-bridge.js')
    .replaceAll('__RENDERER_DRAWS_CONTROLS__', 'true')
    .replaceAll('__STRIP_HEIGHT__', '36')
    .replaceAll('__MOBILE_BRIDGE_AVAILABLE__', 'false')
  runInNewContext(source, { window })
  return { calls, bridge: window.codevalancheDesktop }
}

test('diagnostic_export_save sends the ZIP and title as top-level Tauri arguments', async () => {
  const reply = { ok: true, cancelled: true }
  const { calls, bridge } = loadBridge(reply)
  const zip = 'UEsDBA=='
  const title = 'Salvează diagnosticul'
  const result = await bridge.windowControls.saveDiagnosticPack(zip, title)
  assert.deepEqual(calls, [{ command: 'diagnostic_export_save', args: { zip: 'UEsDBA==', title: 'Salvează diagnosticul' } }])
  assert.equal(result, reply)
})

test('user_browser_agent wraps the complete request and returns the native reply unchanged', async () => {
  const reply = { ok: false, error: 'user_browser_agent_workspace_mismatch' }
  const { calls, bridge } = loadBridge(reply)
  const request = { workspaceId: 'ws-owned', action: 'snapshot', tabId: 'tab-1', owner: 'conversation-2', expectedUrl: 'https://example.test/' }
  const result = await bridge.userBrowser.agent(request)
  assert.deepEqual(calls, [{ command: 'user_browser_agent', args: { request: {
    workspaceId: 'ws-owned', action: 'snapshot', tabId: 'tab-1', owner: 'conversation-2', expectedUrl: 'https://example.test/',
  } } }])
  assert.equal(result, reply)
})

test('playlist_action sends the document receipt and a test-ID click with distinct payloads', () => {
  const { calls, window } = webview({ ok: true })
  const listeners = new Map()
  class Element {
    closest(selector) { return selector === '[data-testid]' ? this : null }
    getAttribute(name) { return name === 'data-testid' ? 'board-new' : null }
  }
  const document = {
    readyState: 'loading',
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    hasFocus: () => false,
    addEventListener: (event, listener) => listeners.set(event, listener),
  }
  const performance = {
    timeOrigin: 1_793_991_903_107,
    now: () => 17,
    getEntriesByType: () => [{ requestStart: 2, responseEnd: 12, loadEventEnd: -1 }],
  }
  runInNewContext(read('playlist_mode/initialization.js'), {
    window, document, performance, location: { pathname: '/studio' },
    Element, Node: { TEXT_NODE: 3 }, MutationObserver: class { observe() {} },
  })
  assert.deepEqual(calls, [])
  listeners.get('DOMContentLoaded')()
  listeners.get('click')({ target: {} })
  listeners.get('click')({ target: new Element() })
  assert.deepEqual(calls, [
    { command: 'playlist_action', args: {
      action: 'boot.navigation', screen: 'native', diagnostic: {
        stage: 'document.ready', kind: 'studio', timeOriginMs: 1_793_991_903_107,
        atMs: 17, visible: true, focused: false, requestStartMs: 2, responseEndMs: 12,
      },
    } },
    { command: 'playlist_action', args: { action: 'board-new', screen: '/studio' } },
  ])
})

test('playlist_action is the bootstrap receipt command only in Playlist mode', () => {
  for (const enabled of [false, true]) {
    const { calls, window } = webview({ ok: true })
    window.__CODEVALANCHE_PLAYLIST__ = enabled
    runInNewContext(read('proxy/bootstrap_handoff.js'), {
      window,
      document: { readyState: 'loading', visibilityState: 'hidden', hasFocus: () => false, addEventListener() {} },
      performance: { timeOrigin: 1_793_991_903_107, now: () => 3 },
      setTimeout: () => 1, requestAnimationFrame: () => 1,
    })
    assert.deepEqual(calls, enabled ? [{ command: 'playlist_action', args: {
      action: 'boot.navigation', screen: 'native', diagnostic: {
        stage: 'bootstrap.script', kind: 'bootstrap', timeOriginMs: 1_793_991_903_107,
        atMs: 3, frameCount: 0, visible: false, focused: false,
      },
    } }] : [])
  }
})
