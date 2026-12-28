// Run with node native-roundtrip.mjs /absolute/path/to/bridge_probe[.exe].
// A simulated extension uses the real wire codec and OS pipe. No browser,
// registry key, network connection or application profile is needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';
import { createInterface } from 'node:readline';
import { decoder, encode } from '../../../browser-extension/wire.js';

const manifest = JSON.parse(await readFile(new URL('../../../browser-extension/manifest.json', import.meta.url)));
const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
const id = digest.slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
const executable = process.argv[2];
assert(executable, 'Pass the bridge_probe executable as the first argument');
const start = args => spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
const broker = start([]);
const lines = createInterface({ input: broker.stdout })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await lines.next()).value);
let host;
const timer = setTimeout(() => {
  host?.kill();
  broker.kill();
  throw Error('Native messaging test timed out');
}, 90_000);

function nativeWrite(message) {
  for (const frame of encode(message)) {
    const payload = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header['writeUInt32' + endianness()](payload.length);
    host.stdin.write(header);
    host.stdin.write(payload);
  }
}

async function* nativeRead() {
  const decode = decoder();
  let buffer = Buffer.alloc(0);
  for await (const chunk of host.stdout) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer['readUInt32' + endianness()]();
      assert(size > 0 && size <= 1024 * 1024);
      if (buffer.length < size + 4) break;
      const frame = JSON.parse(buffer.subarray(4, size + 4));
      buffer = buffer.subarray(size + 4);
      const message = decode(frame);
      if (message) yield message;
    }
  }
}

try {
  assert.deepEqual(await next(), { ready: true });
  const profile = randomUUID();
  const origin = 'chrome-extension://' + id + '/';
  host = start([origin, '--parent-window=0']);
  nativeWrite({ v: 2, type: 'hello', browser: 'chrome', profile });
  assert.deepEqual((await nativeRead().next()).value,
    { v: 1, type: 'hello', ok: false, error: 'protocol_mismatch' });
  host.stdin.end();
  host = start([origin, '--parent-window=0']);
  const frames = nativeRead();
  nativeWrite({ v: 1, type: 'hello', browser: 'chrome', profile });
  assert.deepEqual((await frames.next()).value, { v: 1, type: 'hello', ok: true });
  const session = randomUUID();
  const token = randomUUID();
  for (const action of ['start', 'get_text']) {
    const sample = 'æ🙂ț\r\n文'.repeat(action === 'start' ? 1 : 140_000);
    const envelope = { v: 1, type: 'command', action, session, token, id: randomUUID(), args: { sample } };
    broker.stdin.write(JSON.stringify({ op: 'request', profile, envelope }) + '\n');
    const request = (await frames.next()).value;
    assert.deepEqual(request, envelope);
    const response = { v: 1, type: 'result', ok: true, result: { sample }, session, token, id: request.id };
    nativeWrite(response);
    assert.deepEqual(await next(), { id: request.id, response });
  }
  nativeWrite({ v: 1, type: 'stop', session, token, id: randomUUID() });
  assert.equal((await next()).event.type, 'stop');
  host.stdin.end();
  assert.equal((await next()).event.type, 'disconnect');
  // A fresh worker may reuse its profile but cannot inherit an old task.
  host = start([origin, '--parent-window=0']);
  nativeWrite({ v: 1, type: 'hello', browser: 'chrome', profile });
  assert.equal((await nativeRead().next()).value.ok, true);
  const stale = { v: 1, type: 'command', action: 'tabs_list', session, token, id: randomUUID() };
  broker.stdin.write(JSON.stringify({ op: 'request', profile, envelope: stale }) + '\n');
  assert.deepEqual(await next(), { id: stale.id, error: 'session_not_started' });
  host.stdin.end();
  assert.equal((await next()).event.type, 'disconnect');
  console.log('Native stdio, IPC, extension ID, version, UTF-8 fragments, Stop and reconnect passed.');
} finally {
  clearTimeout(timer);
  host?.kill();
  broker.stdin.end();
}
