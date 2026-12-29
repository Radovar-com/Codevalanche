import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { encode, decoder } from '../wire.js';
import { checkFile, pause, permitted, publicUrl, reviewDestination, safeKey, web } from '../policy.js';
import { popup } from '../consent.js';
import { debuggerFor } from '../cdp.js';

test('development ID matches the exact native host origin; no public listeners', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
    .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, 'ddeibnjiopllmlakfchocghemffinakg');
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.permissions.some(p => ['cookies', 'history', 'bookmarks'].includes(p)), false);
  assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
});

test('UTF-8 native messages are fragmented within 1 MiB and decode byte boundaries', () => {
  const value = { v: 1, type: 'result', data: '𝒜ăț'.repeat(250000) };
  const parts = [...encode(value)];
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => Buffer.byteLength(JSON.stringify(part)) <= 1048576));
  const decode = decoder();
  assert.deepEqual(parts.map(decode).at(-1), value);
  assert.throws(() => decoder()(parts[1]), /invalid_sequence/);
  const mismatch = decoder();
  mismatch(parts[0]);
  assert.throws(() => mismatch({ ...parts[1], id: 'mismatch' }), /invalid_sequence/);
  assert.throws(() => decoder()({ ...parts[0], total: 33 }), /invalid_chunk/);
  assert.throws(() => decoder()({ v: 2 }), /protocol_mismatch/);
  assert.throws(() => [...encode({ body: 'x'.repeat(16 * 1024 * 1024) })], /message_too_large/);
});

test('reject browser pages, credential URLs, hidden files, key material and arbitrary key chords', () => {
  for (const url of ['chrome://settings', 'javascript:void 0', 'data:text/html,test', 'file:///local',
    'https://u:p@example.org', 'https://chromewebstore.google.com./item']) assert.throws(() => web(url));
  assert.equal(publicUrl('https://example.org/page?private=123#secret'), 'https://example.org/page');
  for (const name of ['file.env', '.env.local', 'id_rsa', 'token.pem', '.ssh/id_ed25519', 'a\\b', 'x.pfx']) {
    assert.throws(() => checkFile({ name, dataBase64: 'Zg==' }));
  }
  assert.doesNotThrow(() => checkFile({ name: 'fixture.txt', dataBase64: 'Zg==' }));
  assert.throws(() => safeKey('Ctrl+V'));
  assert.equal(safeKey('Enter'), 'Enter');
});

function signal() {
  const controller = new AbortController();
  return { id: 'a', current: { id: 'request' }, session: 'a', controller, signal: controller.signal,
    prompts: new Map(), once: new Set(), origins: new Set() };
}

test('permission decisions bind exact origin to one task, deny redirects, revoke and stop pending actions', async t => {
  const events = [];
  let listener;
  const session = signal();
  const context = { id: 9, session, frame: 'root', pending: new Set(), attached: true, network: [],
    console: [], inflight: new Set(), references: new Map() };
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    action: { setBadgeText: () => {} }, runtime: { sendMessage: async () => {} },
    debugger: {
      onEvent: { addListener: fn => { listener = fn; } }, onDetach: { addListener() {} },
      sendCommand: async (target, method, params) => { events.push({ method, params }); },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  const ui = popup(new Map([['a', session]]), () => ({}), message => events.push(message));
  await ui.ready;
  async function answer(choice) {
    const view = await ui.handle({ type: 'view' });
    const [request] = view.tasks[0].requests;
    await ui.handle({ type: 'answer', id: request.id, choice });
    return request;
  }
  const one = ui.allow(session, 'https://one.test/foo');
  const same = ui.allow(session, 'https://one.test/bar');
  await answer('once');
  await Promise.all([one, same]);
  assert.equal(ui.allowed(session, 'https://one.test/foo'), true);
  assert.equal(ui.allowed(session, 'http://one.test'), false);
  assert.equal(ui.allowed(session, 'https://one.test:444'), false);
  assert.equal(ui.allowed(signal(), 'https://one.test'), false);
  assert.equal(permitted(session, { 'https://one.test': 'deny' }, 'https://one.test'), false);
  assert.equal(reviewDestination(session, web('https://one.test/path')), false);
  assert.equal(reviewDestination(session, web('https://two.test/path')), true);
  assert.equal(reviewDestination(session, web('https://one.test/?search=data')), true);

  debuggerFor(() => context, ui, () => session.controller.abort());
  listener({ tabId: 9 }, 'Fetch.requestPaused', { requestId: 'r', frameId: 'root',
    request: { url: 'https://other.test/x' }, redirectedRequestId: 'prior' });
  assert.equal((await answer('deny')).origin, 'https://other.test');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1).method, 'Fetch.failRequest');
  assert.ok(!events.some(e => e.method === 'Fetch.continueRequest'));
  await assert.rejects(ui.allow(session, 'https://other.test/a'), /site_blocked/);
  await ui.handle({ type: 'policy', origin: 'https://other.test', choice: 'remove' });
  const second = ui.allow(session, 'https://other.test/b');
  await answer('always');
  await second;
  assert.equal(ui.allowed(signal(), 'https://other.test'), true);
  const action = ui.confirm(session, 'https://other.test', 'click', 'ok');
  await assert.rejects(ui.handle({ type: 'answer', id: 'forged', choice: 'confirm' }));
  const timer = pause(session, 10000);
  session.controller.abort();
  await Promise.all([assert.rejects(timer, /stopped/), assert.rejects(action, /stopped/)]);
  await assert.rejects(ui.allow(session, 'https://other.test'), /stopped/);
});

test('CDP listens recursively, omits network and console content, and respects Chrome Cancel', async t => {
  let onEvent, onDetach;
  const calls = [];
  const session = signal();
  const context = { id: 9, session, attached: true, console: [], network: [], inflight: new Set() };
  globalThis.chrome = { debugger: {
    onEvent: { addListener: fn => { onEvent = fn; } }, onDetach: { addListener: fn => { onDetach = fn; } },
    sendCommand: async (...args) => { calls.push(args); },
  } };
  t.after(() => { delete globalThis.chrome; });
  const api = debuggerFor(() => context, {}, () => session.controller.abort());
  const root = { tabId: 9 };
  onEvent(root, 'Target.attachedToTarget', { targetInfo: { type: 'iframe' }, sessionId: 'child' });
  assert.equal(calls[0][0].sessionId, 'child');
  assert.equal(calls[0][1], 'Target.setAutoAttach');
  assert.equal(calls[0][2].flatten, true);
  onEvent(root, 'Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'should-not-leak' }] });
  onEvent(root, 'Network.responseReceived', { type: 'Document', response: {
    status: 201, headers: { Authorization: 'should-not-leak' }, url: 'should-not-leak' } });
  assert.doesNotMatch(JSON.stringify([context.console, context.network]), /should-not-leak/);
  onDetach(root, 'canceled_by_user');
  assert.equal(session.signal.aborted, true);
  assert.throws(() => api.run(context, 'Page.enable'), /stopped/);
});
