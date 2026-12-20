import { randomBytes } from 'node:crypto'
import { webRemoteHeaders } from './publicConfig.mjs'

/** Hosting must call this for every HTML response, never cache its output. */
export function renderWebRemoteHtml(template, config) {
  const marker = 'content="__WEB_REMOTE_STYLE_NONCE__"'
  if (typeof template !== 'string' || template.split(marker).length !== 2) throw Error('web_remote_html_nonce_marker_invalid')
  const styleNonce = randomBytes(32).toString('base64')
  return {
    body: template.replace(marker, `content="${styleNonce}"`),
    headers: webRemoteHeaders(config, { styleNonce }),
  }
}
