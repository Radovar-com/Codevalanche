import assert from 'node:assert/strict'
import path from 'node:path'
import manifest from '../../lib/generated/contracts/agent-message/manifest.json' with { type: 'json' }
import test from 'node:test'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'

const repo = path.resolve(import.meta.dirname, '../..')
const { outputFiles: [{ text: script }] } = await build({
  stdin: { resolveDir: repo, loader: 'tsx', contents: `
    import { StrictMode } from 'react'
    import { createRoot } from 'react-dom/client'
    import { StaticApplicationProviders } from './desktop/studio-static/components/StaticApplicationProviders'
    function send() {
      const path = '/api/codevalanche-desktop/agent/runs'
      void Promise.all([
        fetch(path, { method: 'POST', body: 'first' }),
        fetch(new Request(location.origin + path + '/fixture/run/stream', { method: 'POST', body: 'second' })),
      ])
    }
    createRoot(document.getElementById('root')).render(
      <StrictMode><StaticApplicationProviders fastBoot={false}>
        <button onClick={send}>Send fixture</button>
      </StaticApplicationProviders></StrictMode>,
    )
  ` },
  bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  tsconfig: path.join(repo, 'tsconfig.json'),
  plugins: [{
    name: 'unrelated-providers',
    setup(builder) {
      builder.onResolve({
        filter: /^(next\/navigation|@\/app\/_components\/GlobalProviders|@\/lib\/theme-provider|\.\/StaticStudio(?:BootstrapProvider|RendererPreferencesGate|HistoryNavigation))$/,
      }, ({ path }) => ({ path, namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export const usePathname = () => location.pathname
        export const ThemeProvider = ({children}) => children
        export const GlobalProviders = ThemeProvider
        export const StaticStudioBootstrapProvider = ThemeProvider
        export const StaticStudioRendererPreferencesGate = ThemeProvider
        export const StaticStudioHistoryNavigation = ThemeProvider
      ` }))
      // The page is read in English; the other languages' texts are most of the script.
      builder.onLoad({ filter: /[\\/]localization[\\/]texts[\\/][^\\/]+[\\/][^\\/]+\.json$/ }, ({ path: file }) => (
        path.basename(path.dirname(file)) === 'en' ? undefined : { contents: '{}', loader: 'json' }
      ))
    },
  }],
})

const header = 'x-codevalanche-message-contract'
const fingerprintHeader = 'x-codevalanche-message-contract-fingerprint'
const revision = String(manifest.revision)
const marker = `${revision}.generation-a`
const positiveHeaders = { [header]: marker, [fingerprintHeader]: manifest.wireSha256 }
const negotiation = ['GET', '/api/codevalanche-desktop/agent/message-contract', revision, null, manifest.wireSha256]
async function mount(t, handshake) {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const calls = []
  await context.route('http://studio.test/**', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === '/studio') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    if (url.pathname === '/api/codevalanche-desktop/settings') return route.fulfill({ status: 503 })
    calls.push([request.method(), url.pathname, request.headers()[header], request.postData(), request.headers()[fingerprintHeader] ?? null])
    if (url.pathname === '/api/codevalanche-desktop/agent/message-contract') {
      return handshake?.(route) ?? route.fulfill({ status: 204, headers: positiveHeaders })
    }
    return route.fulfill({ status: 200, json: { ok: true } })
  })
  async function open() {
    const page = await context.newPage()
    await page.goto('http://studio.test/studio')
    await page.addScriptTag({ content: script })
    return page
  }
  return { open, calls }
}

for (const [label, status, body] of [
  ['old engine', 404, 'native_route_not_found'],
  ['different contract revision', 409, 'Fixture window is incompatible.'],
]) {
  test(`${label} shows compatibility copy before exposing Send`, async t => {
    const { open, calls } = await mount(t, route =>
      route.fulfill({ status, contentType: 'text/plain', body }),
    )
    const page = await open()
    const alert = page.getByRole('alert')
    await alert.waitFor({ timeout: 5000 })
    assert.match(await alert.innerText(), /version.*restart/i)
    assert.equal(await alert.getByRole('button', { name: 'Try again' }).count(), 0)
    assert.equal(await page.getByRole('button', { name: 'Send fixture' }).count(), 0)
    assert.deepEqual(calls, [negotiation])
  })
}

test('each window negotiates once even when two message requests are made immediately', async t => {
  const { open, calls } = await mount(t)
  const page = await open()
  const posts = ['/agent/runs', '/run/stream'].map(ending =>
    page.waitForResponse(response => response.url().endsWith(ending), { timeout: 3000 }),
  )
  await page.getByRole('button', { name: 'Send fixture' }).click()
  await Promise.all(posts)
  const second = await open()
  await second.getByRole('button', { name: 'Send fixture' }).waitFor({ timeout: 3000 })
  assert.deepEqual(calls.filter(([method]) => method === 'GET'), [
    negotiation,
    negotiation,
  ])
  assert.deepEqual(calls.filter(([method]) => method === 'POST').sort((a, b) => a[1].localeCompare(b[1])), [
    ['POST', '/api/codevalanche-desktop/agent/runs', marker, 'first', null],
    ['POST', '/api/codevalanche-desktop/agent/runs/fixture/run/stream', marker, 'second', null],
  ])
})

for (const [label, fail] of [
  ['network error', route => route.abort('failed')],
  ['engine starting', route => route.fulfill({ status: 503 })],
  ['unclassified 404', route => route.fulfill({ status: 404 })],
]) {
  test(`${label} offers retry in the same Studio window before opening Send`, async t => {
    let attempts = 0
    const { open, calls } = await mount(t, route => {
      attempts += 1
      return attempts === 1 ? fail(route) : route.fulfill({ status: 204, headers: positiveHeaders })
    })
    const page = await open()
    const alert = page.getByRole('alert')
    await alert.waitFor({ timeout: 5000 })
    assert.match(await alert.innerText(), /connection was interrupted/i)
    assert.equal(await page.getByRole('button', { name: 'Send fixture' }).count(), 0)
    assert.equal(attempts, 1)
    await alert.getByRole('button', { name: 'Try again' }).click()
    await page.getByRole('button', { name: 'Send fixture' }).waitFor({ timeout: 5000 })
    assert.equal(await alert.count(), 0)
    assert.equal(attempts, 2)
    assert.equal(calls.some(([method]) => method === 'POST'), false)
  })
}

for (const [label, fingerprint] of [['wrong fingerprint', '0'.repeat(64)], ['missing fingerprint', null]]) {
  test(`${label} follows the embedded revision's compatibility policy`, async t => {
    const { open, calls } = await mount(t, route => route.fulfill({
      status: 204,
      headers: fingerprint === null ? { [header]: marker } : { [header]: marker, [fingerprintHeader]: fingerprint },
    }))
    const page = await open()
    const send = page.getByRole('button', { name: 'Send fixture' })
    const legacyWithoutFingerprint = fingerprint === null && revision === '1'
      && manifest.wireSha256 === manifest.legacyRevision1WireSha256
    if (legacyWithoutFingerprint) {
      await send.waitFor({ timeout: 5000 })
    } else {
      const alert = page.getByRole('alert')
      await alert.waitFor({ timeout: 5000 })
      assert.match(await alert.innerText(), /version.*restart/i)
      assert.equal(await send.count(), 0)
    }
    assert.deepEqual(calls, [negotiation])
  })
}
