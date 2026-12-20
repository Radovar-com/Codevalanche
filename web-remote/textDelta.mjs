/**
 * The browser side of catalog text deltas (producer: desktop/bridge/webRemoteTextDelta.mjs).
 * The reader announces `?textDelta=1`, keeps the last catalog it holds and
 * appends each delta only when its offset equals the body's current length.
 * A mismatch asks for a fresh snapshot; two mismatches in a row turn deltas
 * off for this reader, which then reads full catalogs like an older client.
 */
const VERSION = 1
const FINGERPRINT = /^[a-f0-9]{64}$/
const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value, fields) => record(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',')

function validDeltas(deltas) {
  return Array.isArray(deltas) && deltas.length <= 4096 && deltas.every(delta => exact(delta, ['conversationId', 'messageId', 'partId', 'offset', 'text'])
    && typeof delta.conversationId === 'string' && typeof delta.messageId === 'string' && delta.partId === 'body'
    && Number.isSafeInteger(delta.offset) && delta.offset >= 0 && typeof delta.text === 'string')
}

/** Appends to copies; null when any delta does not continue the held text. */
function applyDeltas(catalog, deltas) {
  const conversations = [...catalog.conversations]
  for (const delta of deltas) {
    const index = conversations.findIndex(row => row?.id === delta.conversationId)
    if (index < 0 || !Array.isArray(conversations[index].messages)) return null
    const messages = [...conversations[index].messages]
    const position = messages.findIndex(message => message?.id === delta.messageId)
    if (position < 0 || typeof messages[position].body !== 'string' || messages[position].body.length !== delta.offset) return null
    messages[position] = { ...messages[position], body: messages[position].body + delta.text }
    conversations[index] = { ...conversations[index], messages }
  }
  return { ...catalog, conversations }
}

export function createWebRemoteTextDeltaReader() {
  let catalog = null, fingerprint = null, mismatches = 0, enabled = true
  const mismatch = () => {
    catalog = fingerprint = null
    if (++mismatches >= 2) enabled = false
    return { resnapshot: true }
  }
  return Object.freeze({
    get enabled() { return enabled },
    /** The catalog path this reader asks for next. */
    path(base = '/companion/options') {
      if (!enabled) return base
      return `${base}?textDelta=${VERSION}${fingerprint ? `&base=${fingerprint}` : ''}`
    },
    /** `{ catalog }` to show, or `{ resnapshot: true }` to read again. */
    read(body) {
      const marker = record(body) ? body.textDelta : undefined
      if (marker === undefined || !enabled) {
        // A PC without deltas, or a reader that turned them off: a full catalog.
        catalog = fingerprint = null
        return { catalog: body }
      }
      if (!record(marker) || marker.v !== VERSION || !FINGERPRINT.test(marker.fingerprint ?? '')) return mismatch()
      if (!('deltas' in marker)) {
        const { textDelta: _marker, ...full } = body
        if (!Array.isArray(full.conversations)) return mismatch()
        catalog = full; fingerprint = marker.fingerprint
        return { catalog }
      }
      if (!exact(marker, ['v', 'base', 'fingerprint', 'deltas']) || !exact(body, ['ok', 'textDelta']) || !validDeltas(marker.deltas)
        || !catalog || marker.base !== fingerprint) return mismatch()
      const next = applyDeltas(catalog, marker.deltas)
      if (!next) return mismatch()
      catalog = next; fingerprint = marker.fingerprint; mismatches = 0
      return { catalog }
    },
  })
}

/** One catalog read: a delta that does not fit is followed at once by a snapshot read. */
export async function readWebRemoteCatalog(reader, request) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await request(reader.path())
    if (response.status !== 200) return response
    const read = reader.read(response.body)
    if (!read.resnapshot) return { ...response, body: read.catalog }
  }
  throw Error('web_remote_options_invalid')
}
