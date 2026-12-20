import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserRemoteTransport} from '../../lib/browser-remote/browserRemoteTransport.ts';
import {advanceTransportClock, browserRemoteWithClock, nextPeerRequest} from './browserRemoteTransportProbe.mjs';

// Controlled in-process sockets and a test vault: this does not qualify Chrome,
// native IndexedDB, TLS, a PC producer, or any live deployment.
test('an already aborted connection never opens phone authority or schedules reconnect', async t => {
  const fixture = await browserRemoteWithClock(t);
  const controller = new AbortController();
  controller.abort();
  const transport = createBrowserRemoteTransport({ pairingStore: fixture.vault, WebSocketImpl: fixture.Socket, reconnectDelayMs: 5 });
  const states = [];
  transport.subscribe(state => states.push(state.status));
  try {
    await assert.rejects(transport.connect(fixture.pairing, { signal: controller.signal }), error => error.delivery === 'refused');
    const statesAtRefusal = states.slice();
    await advanceTransportClock(t, 35);
    assert.deepEqual(states, statesAtRefusal, 'an aborted selection must not start another connection');
    assert.equal(transport.state.status, 'disconnected');
    assert.equal(fixture.phoneCount(), 0);
    assert.equal(fixture.requests.length, 0);
  } finally {
    transport.disconnect();
    await fixture.close();
  }
});

test('aborting connection authority after a write reached the peer retains unknown and blocks replay', { timeout: 2000 }, async t => {
  const fixture = await browserRemoteWithClock(t);
  const controller = new AbortController();
  const transport = createBrowserRemoteTransport({ pairingStore: fixture.vault, WebSocketImpl: fixture.Socket, reconnectDelayMs: 5 });
  const states = [];
  transport.subscribe(state => states.push(state.status));
  const input = { method: 'POST', path: '/companion/browser/dispatch', body: { operationId: 'projects.create', params: {}, payload: { name: 'Controlled test' } }, requestId: 'aborted-connection-write' };
  try {
    await transport.connect(fixture.pairing, { signal: controller.signal });
    t.mock.timers.tick(0);
    fixture.holdPath(input.path);
    const reached = nextPeerRequest(t, fixture);
    const pending = transport.request(input).catch(error => error);
    assert.equal((await reached).path, input.path);
    controller.abort();
    assert.equal((await pending).delivery, 'unknown');
    const statesAtAbort = states.slice();
    await advanceTransportClock(t, 35);
    assert.deepEqual(states, statesAtAbort, 'aborting the active connection must not schedule a retry');
    assert.equal(transport.state.status, 'disconnected');
    assert.equal(fixture.phoneCount(), 0);
    assert.equal(fixture.requests.length, 1);
    assert.equal((await fixture.vault.load()).deviceId, fixture.pairing.deviceId);

    fixture.holdPath(null);
    await transport.connect(fixture.pairing);
    t.mock.timers.tick(0);
    await assert.rejects(transport.request(input), error => error.code === 'browser_remote_intent_already_used');
    assert.equal(fixture.requests.length, 1);
  } finally {
    transport.disconnect();
    await fixture.close();
  }
});

test('a pre-aborted request is refused before peer delivery and preserves the connected channel', { timeout: 2000 }, async t => {
  const fixture = await browserRemoteWithClock(t);
  const controller = new AbortController();
  controller.abort();
  const transport = createBrowserRemoteTransport({ pairingStore: fixture.vault, WebSocketImpl: fixture.Socket, reconnectDelayMs: 5 });
  const reserveStamp = t.mock.method(fixture.vault, 'reserveAuthStamp');
  try {
    await transport.connect(fixture.pairing);
    t.mock.timers.tick(0);
    await assert.rejects(
      transport.request({ method: 'POST', path: '/companion/browser/dispatch', body: { operationId: 'projects.create', payload: { name: 'Not sent' } }, requestId: 'pre-aborted-write', signal: controller.signal }),
      error => error.code === 'browser_remote_aborted' && error.delivery === 'refused',
    );
    await advanceTransportClock(t, 35);
    assert.equal(reserveStamp.mock.callCount(), 0, 'a refused pre-aborted write must not start a delayed send');
    assert.equal(fixture.requests.length, 0);
    assert.equal(transport.state.status, 'connected');
    assert.equal((await transport.request({ method: 'GET', path: '/status' })).status, 200);
    assert.deepEqual(fixture.requests.map(packet => packet.method), ['GET']);
  } finally {
    transport.disconnect();
    await fixture.close();
  }
});
