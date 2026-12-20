/** Public deployment metadata only. Pairing credentials remain in Sol2's vault. */
import { BrowserRemoteError } from './browserRemoteErrors.mjs';
const fields = new Set(['version', 'relayBaseUrl', 'allowedViewerOrigins']);
function parseUrl(value, originOnly, allowLoopback) {
  if (typeof value !== 'string' || value.length > 2048) throw new BrowserRemoteError('public_config_url_invalid');
  let url;
  try { url = new URL(value); } catch { throw new BrowserRemoteError('public_config_url_invalid'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(allowLoopback && loopback && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || (originOnly && url.pathname !== '/')) {
    throw new BrowserRemoteError('public_config_url_refused');
  }
  return originOnly ? url.origin : url.href.replace(/\/$/, '');
}
export function readBrowserRemoteConfig(value, { viewerOrigin, allowLoopback = false } = {}) {
  if (value == null) return Object.freeze({ version: 1, relayBaseUrl: null, allowedViewerOrigins: Object.freeze([]), setupRequired: true });
  if (typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || Object.keys(value).some(key => !fields.has(key))) throw new BrowserRemoteError('public_config_shape_refused');
  const origins = value.allowedViewerOrigins ?? [];
  if (!Array.isArray(origins) || origins.length > 16) throw new BrowserRemoteError('public_config_origins_invalid');
  const allowedViewerOrigins = [...new Set(origins.map(origin => parseUrl(origin, true, allowLoopback)))];
  const relayBaseUrl = value.relayBaseUrl == null ? null : parseUrl(value.relayBaseUrl, false, allowLoopback);
  if (relayBaseUrl && allowedViewerOrigins.length === 0) throw new BrowserRemoteError('public_config_viewer_origins_required');
  if (viewerOrigin && relayBaseUrl && !allowedViewerOrigins.includes(parseUrl(viewerOrigin, true, allowLoopback))) throw new BrowserRemoteError('viewer_origin_refused');
  return Object.freeze({ version: 1, relayBaseUrl, allowedViewerOrigins: Object.freeze(allowedViewerOrigins), setupRequired: relayBaseUrl == null });
}
export function browserRemoteHeaders(config, pathname) {
  let relay = '';
  if (config.relayBaseUrl) {
    const endpoint = new URL(config.relayBaseUrl);
    const httpOrigin = endpoint.origin;
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    relay = ` ${httpOrigin} ${endpoint.origin}`;
  }
  return {
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'${relay}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self';`,
    'Cache-Control': /^\/assets\/[^/]+\.[a-f0-9]{12,}\.[a-z0-9]+$/.test(pathname) ? 'public, max-age=31536000, immutable' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}
/** Entry mounts into #root; it must handle setupRequired before offering transport connect. */
export async function loadBrowserRemoteConfig({ fetchImplementation = globalThis.fetch, viewerOrigin = globalThis.location?.origin, signal } = {}) {
  const response = await fetchImplementation('/browser-remote-config.json', { cache: 'no-store', credentials: 'omit', signal });
  if (response.status === 404) return readBrowserRemoteConfig(null);
  if (!response.ok) throw new BrowserRemoteError('public_config_unavailable');
  const text = await response.text();
  if (text.length > 8192) throw new BrowserRemoteError('public_config_too_large');
  let value;
  try { value = JSON.parse(text); } catch { throw new BrowserRemoteError('public_config_invalid_json'); }
  const config = readBrowserRemoteConfig(value, { viewerOrigin });
  if (!config.setupRequired && !viewerOrigin) throw new BrowserRemoteError('viewer_origin_required');
  return config;
}
