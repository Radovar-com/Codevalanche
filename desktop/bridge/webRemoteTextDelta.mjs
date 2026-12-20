import { createHash } from 'node:crypto'

/**
 * Text deltas for the conversation catalog a remote client reads
 * (`GET /companion/options`). While an agent streams, the only thing that
 * changes between two reads is the tail of one assistant message body, yet
 * every read used to carry the whole catalog again.
 *
 * Negotiation, versioned and opt-in: a client that understands deltas asks
 * `?textDelta=1` (and `&base=<fingerprint>` once it holds a snapshot). Any
 * other client (the phone app, an older browser) sends no such query and
 * keeps receiving the unchanged full catalog.
 *
 * Wire format v1, for a client that asked:
 *   snapshot  the upstream catalog plus `textDelta: { v: 1, fingerprint }`
 *   delta     `{ ok: true, textDelta: { v: 1, base, fingerprint, deltas } }`
 *             with deltas `[{ conversationId, messageId, partId: 'body', offset, text }]`
 * `offset` counts UTF-16 code units (JavaScript string length): the client
 * checks it equals its current body length before appending. Anything that is
 * not a pure append (an edit, a truncation, a new or removed message, a
 * changed title, model or status) is answered with a full snapshot.
 */
export const TEXT_DELTA_VERSION = 1
export const TEXT_DELTA_COALESCE_MS = 50
const TEXT_DELTA_SESSIONS = 8
const FINGERPRINT = /^[a-f0-9]{64}$/

const fingerprintOf = text => createHash('sha256').update(text, 'utf8').digest('hex')
const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
const without = (value, key) => { const { [key]: _omitted, ...rest } = value; return rest }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** The capability a request announces, or null for a full-update client. */
export function readTextDeltaRequest(path) {
  let query
  try { query = new URL(path, 'https://web-remote.invalid').searchParams } catch { return null }
  if (query.get('textDelta') !== String(TEXT_DELTA_VERSION) || query.getAll('textDelta').length !== 1) return null
  const base = query.get('base')
  return { base: base !== null && FINGERPRINT.test(base) && query.getAll('base').length === 1 ? base : null }
}

/** The phone's catalog read (`GET /companion/options`, long-poll or plain).
 * No delta key at all: a full-update phone, answered byte for byte as before.
 * `textDelta=1` once, with at most one 64-hex `base`: a delta reader. Anything
 * else (another version, a garbled or repeated key, a base without
 * `textDelta`) is refused with 400, on which the phone stops asking. */
export function readPhoneTextDeltaQuery(searchParams) {
  const versions = searchParams.getAll('textDelta'), bases = searchParams.getAll('base')
  if (!versions.length && !bases.length) return { ok: true, request: null }
  if (versions.length !== 1 || versions[0] !== String(TEXT_DELTA_VERSION) || bases.length > 1 || (bases.length && !FINGERPRINT.test(bases[0]))) return { ok: false }
  return { ok: true, request: { base: bases[0] ?? null } }
}

/** The path without the delta query: the PC route and its checks never see it. */
export function stripTextDeltaQuery(path) {
  const url = new URL(path, 'https://web-remote.invalid')
  url.searchParams.delete('textDelta'); url.searchParams.delete('base')
  return url.pathname + url.search
}

/** Appended text per message body, or null when anything else changed. */
export function diffCatalogText(previous, next) {
  if (!record(previous) || !record(next) || !Array.isArray(previous.conversations) || !Array.isArray(next.conversations)) return null
  if (previous.conversations.length !== next.conversations.length || !same(without(previous, 'conversations'), without(next, 'conversations'))) return null
  const deltas = []
  for (const [index, before] of previous.conversations.entries()) {
    const after = next.conversations[index]
    if (!record(before) || !record(after) || !Array.isArray(before.messages) || !Array.isArray(after.messages)
      || before.messages.length !== after.messages.length || !same(without(before, 'messages'), without(after, 'messages'))) return null
    for (const [position, old] of before.messages.entries()) {
      const message = after.messages[position]
      if (!record(old) || !record(message) || !same(without(old, 'body'), without(message, 'body'))) return null
      if (old.body === message.body) continue
      if (typeof old.body !== 'string' || typeof message.body !== 'string' || !message.body.startsWith(old.body)
        || typeof after.id !== 'string' || typeof message.id !== 'string') return null
      deltas.push({ conversationId: after.id, messageId: message.id, partId: 'body', offset: old.body.length, text: message.body.slice(old.body.length) })
    }
  }
  return deltas
}

/** One remote client's last delivered catalog. Bounded: the oldest client is
 * forgotten first and simply receives a snapshot on its next read. */
export function createTextDeltaProducer({ now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), coalesceMs = TEXT_DELTA_COALESCE_MS } = {}) {
  const sessions = new Map()
  return Object.freeze({
    /** Appends arriving closer together than `coalesceMs` are answered together. */
    async pace(clientId) {
      const last = sessions.get(clientId)?.answeredAt
      const wait = last === undefined ? 0 : last + coalesceMs - now()
      if (wait > 0) await sleep(wait)
    },
    /** The response text for a capable client; non-200 and non-JSON answers pass through. */
    encode(clientId, request, upstream) {
      if (!request || upstream.status !== 200) return upstream
      let catalog
      try { catalog = JSON.parse(upstream.text) } catch { return upstream }
      if (!record(catalog) || catalog.ok === false || !Array.isArray(catalog.conversations)) return upstream
      const fingerprint = fingerprintOf(upstream.text)
      const previous = sessions.get(clientId)
      sessions.delete(clientId)
      sessions.set(clientId, { fingerprint, catalog, answeredAt: now() })
      while (sessions.size > TEXT_DELTA_SESSIONS) sessions.delete(sessions.keys().next().value)
      if (previous && request.base === previous.fingerprint) {
        const deltas = previous.fingerprint === fingerprint ? [] : diffCatalogText(previous.catalog, catalog)
        if (deltas) return { ...upstream, text: JSON.stringify({ ok: true, textDelta: { v: TEXT_DELTA_VERSION, base: previous.fingerprint, fingerprint, deltas } }) }
      }
      return { ...upstream, text: JSON.stringify({ ...catalog, textDelta: { v: TEXT_DELTA_VERSION, fingerprint } }) }
    },
    forget(clientId) { sessions.delete(clientId) },
  })
}
