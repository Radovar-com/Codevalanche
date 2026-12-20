import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../web-remote/hosting/cloudflare/worker.mjs'

const config = { accountOrigin: 'https://example.supabase.co', publishableKey: 'sb_publishable_fixture', relayOrigin: 'https://relay.example', viewerOrigin: 'https://remote.example', setupRequired: false }
const template = '<!doctype html><meta name="web-remote-style-nonce" content="__WEB_REMOTE_STYLE_NONCE__"><div id="root"></div>'
const assets = { fetched: [], async fetch(request) {
  const path = new URL(request.url).pathname; this.fetched.push(path)
  if (path === '/index.html') return new Response(template, { headers: { 'Content-Security-Policy': "style-src 'self'" } })
  if (path === '/config.json') return new Response(JSON.stringify(config))
  if (path === '/assets/app.js') return new Response('js')
  return new Response('not found', { status: 404 })
} }
const get = (path, method = 'GET') => worker.fetch(new Request(`https://remote.example${path}`, { method }), { ASSETS: assets })

test('every HTML response gets a fresh nonce and exactly one matching CSP, callback included', async () => {
  const seen = new Set()
  for (const path of ['/', '/index.html', '/oauth/callback', '/']) {
    const response = await get(path)
    assert.equal(response.status, 200)
    const body = await response.text(), csp = response.headers.get('content-security-policy')
    const meta = /content="([A-Za-z0-9+/]{43}=)"/.exec(body)?.[1]
    assert.ok(meta, 'nonce placed in the page')
    assert.equal(body.includes('__WEB_REMOTE_STYLE_NONCE__'), false)
    assert.ok(csp.includes(`style-src 'self' 'nonce-${meta}'`))
    assert.equal(csp.includes("unsafe-inline") || csp.includes('unsafe-eval'), false)
    assert.ok(csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'") && csp.includes("style-src-attr 'none'"))
    assert.ok(csp.includes('wss://relay.example'))
    assert.equal(csp.split('Content-Security-Policy').length, 1)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    seen.add(meta)
  }
  assert.equal(seen.size, 4, 'two consecutive responses never share a nonce')
})

test('non-HTML paths pass straight to static assets; only GET/HEAD render the page', async () => {
  assets.fetched.length = 0
  assert.equal(await (await get('/assets/app.js')).text(), 'js')
  assert.deepEqual(assets.fetched, ['/assets/app.js'])
  assert.equal((await get('/oauth/other')).status, 404)
  assert.equal((await get('/', 'POST')).status, 405)
  const head = await get('/oauth/callback', 'HEAD')
  assert.equal(head.status, 200); assert.equal(await head.text(), '')
})

test('a template without exactly one nonce marker is never served', async () => {
  const broken = { fetch: async request => new URL(request.url).pathname === '/index.html' ? new Response('<html>no marker</html>') : new Response(JSON.stringify(config)) }
  const response = await worker.fetch(new Request('https://remote.example/'), { ASSETS: broken })
  assert.equal(response.status, 503)
  assert.equal((await response.text()).includes('<html>'), false)
})
