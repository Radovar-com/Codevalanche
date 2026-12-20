const fields = new Set(['accountOrigin', 'publishableKey', 'relayOrigin', 'viewerOrigin', 'setupRequired'])
const invalid = () => { throw Error('web_remote_public_config_invalid') }
function origin(value, viewer = false) {
  if (typeof value !== 'string' || value.length > 2048) invalid()
  let url
  try { url = new URL(value) } catch { invalid() }
  if (value !== url.origin && value !== url.origin + '/' || url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || url.protocol !== 'https:' && !(viewer && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) invalid()
  return url.origin
}
function publicKey(value) {
  if (typeof value !== 'string' || value.length > 4096 || /\s/.test(value)) invalid()
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(value)) return value
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) invalid()
  try {
    const decode = part => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))))
    const [header, claims] = value.split('.').slice(0, 2).map(decode)
    if (header?.alg !== 'HS256' || claims?.role !== 'anon') invalid()
  } catch { invalid() }
  return value
}
/** Only public deployment metadata. No ambient environment or credential files. */
export function readWebRemotePublicConfig(value = null) {
  if (value === null) value = {}
  if (typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).some(key => !fields.has(key))) invalid()
  const names = ['accountOrigin', 'publishableKey', 'relayOrigin', 'viewerOrigin']
  const empty = names.every(name => value[name] === undefined || value[name] === '')
  const config = empty ? { accountOrigin: '', publishableKey: '', relayOrigin: '', viewerOrigin: '', setupRequired: true } : {
    accountOrigin: origin(value.accountOrigin), publishableKey: publicKey(value.publishableKey),
    relayOrigin: origin(value.relayOrigin), viewerOrigin: origin(value.viewerOrigin, true), setupRequired: false,
  }
  if (value.setupRequired !== undefined && value.setupRequired !== config.setupRequired) invalid()
  return Object.freeze(config)
}
export const readWebRemoteConfig = readWebRemotePublicConfig
export function webRemoteHeaders(input, { styleNonce } = {}) {
  if (styleNonce !== undefined && (typeof styleNonce !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(styleNonce))) throw Error('web_remote_style_nonce_invalid')
  const config = readWebRemotePublicConfig(input)
  const endpoints = config.setupRequired ? '' : ` ${config.accountOrigin} ${config.relayOrigin} ${config.relayOrigin.replace(/^https:/, 'wss:')}`
  return {
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'${styleNonce ? ` 'nonce-${styleNonce}'` : ''}; style-src-attr 'none'; img-src 'self' data:; font-src 'self'; connect-src 'self'${endpoints}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; worker-src 'none';`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  }
}
