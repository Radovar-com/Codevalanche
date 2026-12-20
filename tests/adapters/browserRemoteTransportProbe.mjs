import { setImmediate as nextTurn } from 'node:timers/promises';
import { browserRemoteNodeFixture } from '../_helpers/browserRemoteNodeFixture.mjs';

export async function browserRemoteWithClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await browserRemoteNodeFixture();
  t.mock.timers.tick(0);
  return fixture;
}

export function nextPeerRequest(t, fixture) {
  const { promise, resolve } = Promise.withResolvers();
  // The fixture records validated peer deliveries in this array.
  const append = (...packets) => {
    delete fixture.requests.push;
    const count = fixture.requests.push(...packets);
    resolve(packets[0]);
    return count;
  };
  fixture.requests.push = append;
  t.after(() => {
    if (fixture.requests.push === append) delete fixture.requests.push;
  });
  return promise;
}

export function nextTransportStatus(t, transport, status) {
  return new Promise(resolve => {
    const unsubscribe = transport.subscribe(state => {
      if (state.status !== status) return;
      unsubscribe();
      resolve(state);
    });
    t.after(unsubscribe);
  });
}

export async function advanceTransportClock(t, milliseconds) {
  await nextTurn();
  t.mock.timers.tick(milliseconds);
  await nextTurn();
}
