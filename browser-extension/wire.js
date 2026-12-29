const CHUNK = 512 * 1024;
const MAX_SIZE = 16 * 1024 * 1024;
const FRAME = 1024 * 1024;

export function* encode(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length > MAX_SIZE) throw Error('message_too_large');
  if (bytes.length <= FRAME) {
    yield value;
    return;
  }
  const id = crypto.randomUUID();
  const total = Math.ceil(bytes.length / CHUNK);
  for (let index = 0; index < total; index++) {
    const part = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
    let binary = '';
    for (let i = 0; i < part.length; i += 8192) {
      binary += String.fromCharCode(...part.subarray(i, i + 8192));
    }
    yield { v: 1, type: 'chunk', id, index, total, data: btoa(binary) };
  }
}

// The pipe writer serializes whole messages. Never retain concurrent partial
// messages or treat malformed fragments as independent commands.
export function decoder() {
  let partial;
  return (value) => {
    if (value?.v !== 1) throw Error('protocol_mismatch');
    if (value.type !== 'chunk') {
      if (partial) throw Error('missing_chunk');
      return value;
    }
    const { id, index, total, data } = value;
    if (typeof id !== 'string' || !id || id.length > 256 ||
        !Number.isInteger(total) || total < 2 || total > MAX_SIZE / CHUNK ||
        !Number.isInteger(index) || index < 0 || index >= total ||
        typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(CHUNK / 3)) {
      throw Error('invalid_chunk');
    }
    if (!partial && !index) partial = { id, total, next: 0, bytes: new Uint8Array(total * CHUNK) };
    if (partial?.id !== id || partial.total !== total || partial.next !== index) throw Error('invalid_sequence');
    const binary = atob(data);
    if (!binary.length || binary.length > CHUNK || (index + 1 < total && binary.length !== CHUNK)) {
      throw Error('invalid_size');
    }
    const start = index * CHUNK;
    for (let i = 0; i < binary.length; i++) partial.bytes[start + i] = binary.charCodeAt(i);
    if (++partial.next < total) return null;
    const complete = partial.bytes.subarray(0, start + binary.length);
    partial = undefined;
    const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(complete));
    if (message?.v !== 1 || message.type === 'chunk') throw Error('invalid_envelope');
    return message;
  };
}
