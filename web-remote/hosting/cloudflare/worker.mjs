// Web remote hosting on Cloudflare Workers (free plan), web-remote/DEPLOY-PLAN.md
// section 4. Static assets come from the web-remote/build.mjs output. Every HTML
// response (/, /index.html, /oauth/callback) is rendered HERE with a fresh
// 32-byte style nonce and the ONE matching CSP, exactly like renderHtml.mjs:
// the static `_headers` policy never reaches a document, the template is never
// served raw and the nonce is never fixed at build time.
import { webRemoteHeaders } from '../../publicConfig.mjs'

const MARKER = 'content="__WEB_REMOTE_STYLE_NONCE__"'
export const WEB_REMOTE_HTML_PATHS = Object.freeze(['/', '/index.html', '/oauth/callback'])

function nonce(cryptoProvider) {
  const bytes = cryptoProvider.getRandomValues(new Uint8Array(32))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

async function asset(env, url, path) {
  const response = await env.ASSETS.fetch(new Request(new URL(path, url), { method: 'GET' }))
  if (!response.ok) throw Error('web_remote_asset_unavailable')
  return response
}

export async function renderWebRemoteDocument(request, env, cryptoProvider = globalThis.crypto) {
  const url = new URL(request.url)
  const template = await (await asset(env, url, '/index.html')).text()
  const config = await (await asset(env, url, '/config.json')).json()
  if (template.split(MARKER).length !== 2) throw Error('web_remote_html_nonce_marker_invalid')
  const styleNonce = nonce(cryptoProvider)
  const headers = { ...webRemoteHeaders(config, { styleNonce }), 'Content-Type': 'text/html; charset=utf-8' }
  return new Response(request.method === 'HEAD' ? null : template.replace(MARKER, `content="${styleNonce}"`), { status: 200, headers })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (!WEB_REMOTE_HTML_PATHS.includes(url.pathname)) return env.ASSETS.fetch(request)
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } })
    try { return await renderWebRemoteDocument(request, env) }
    catch { return new Response('web_remote_unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' } }) }
  },
}
