import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { launchFixture, until } from './fixture.mjs';

const controls = '<p></p><input aria-label="Field">' +
  '<script>document.querySelector("p").textContent=window.name || "Parent";' +
  'document.body.dataset.keys="";' +
  'document.addEventListener("keydown", event => document.body.dataset.keys += event.key);</script>';

test('focused frame, network isolation and manual completion without replay', { timeout: 180000 }, async t => {
  const held = { A: Promise.withResolvers(), C: Promise.withResolvers() };
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url.startsWith('/slow-')) return held[request.url.slice(6)].resolve(response);
    if (request.url === '/') {
      const cross = 'http://localhost:' + server.address().port;
      return response.end('<title>Frames</title>' + controls +
        '<iframe name="A" src="/controls"></iframe><iframe name="B" src="/controls"></iframe>' +
        '<iframe name="C" src="' + cross + '/controls"></iframe>');
    }
    response.end(controls);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const { context, worker, send, result, approve, popup } = await launchFixture(t);
  const run = async (action, args = {}, choice) => {
    const id = await send(action, args);
    if (choice) await approve(choice);
    return result(id);
  };
  await run('start');
  const opened = await run('tab_open', { url }, 'once');
  const tab = context.pages().find(p => p.url() === url);
  await tab.bringToFront();
  const root = await run('read_page');
  const target = {};
  for (const { frameId, origin } of root.frames) {
    const child = await run('read_page', { frameId }, origin.includes('localhost') ? 'once' : undefined);
    const name = child.nodes.find(node => node.role === 'paragraph').name;
    target[name] = { frameId, ref: child.nodes.find(node => node.name === 'Field').ref };
  }
  assert.deepEqual(Object.keys(target).sort(), ['A', 'B', 'C']);
  const child = name => tab.frame({ name });
  const input = name => child(name).locator('input');
  const keys = name => child(name).locator('body').getAttribute('data-keys');
  await t.test('a key cannot reach an unrelated focused frame', async () => {
    await input('A').focus();
    for (const name of ['B', 'C']) {
      const noRef = await send('press_key', { frameId: target[name].frameId, key: 'Enter' });
      assert.equal(await result(noRef, false), 'focus_missing_supply_ref');
      const useRef = await send('press_key', { ...target[name], key: 'Enter' });
      await popup.locator('[data-choice=confirm]').waitFor();
      await input('A').focus();
      await approve('confirm');
      const delivered = await result(useRef);
      assert.equal(delivered.targetedKey, true);
      assert.equal(await keys(name), 'Enter');
      assert.equal(await keys('A'), '');
      assert.equal(await tab.locator('body').getAttribute('data-keys'), '');
    }
  });

  await t.test('network_idle ignores a busy sibling at the same URL, and sees remote frame traffic', async () => {
    const stall = async name => {
      await child(name).evaluate(() => {
        void fetch('/slow-' + window.name).then(response => response.text()).then(text => {
          document.body.dataset.finished = text;
        });
      });
      return held[name].promise;
    };
    const wait = name => send('wait_for', { frameId: target[name].frameId, condition: 'network_idle', timeoutMs: 1800 });
    const first = await stall('A');
    const remote = await stall('C');
    try {
      assert.equal((await result(await wait('B'))).matched, true);
      assert.equal(await result(await wait('A'), false), 'wait_timeout');
      assert.equal(await result(await wait('C'), false), 'wait_timeout');
    } finally { first.end('ok'); remote.end('ok'); }
    await child('C').locator('body[data-finished="ok"]').waitFor();
    assert.equal((await result(await wait('C'))).matched, true);
  });

  await t.test('navigation notices a same-URL iframe reload without top-level navigation', async () => {
    await worker.evaluate(() => {
      const original = chrome.webNavigation.getFrame.bind(chrome.webNavigation);
      globalThis.transport.reads = 0;
      chrome.webNavigation.getFrame = async details => {
        const frame = await original(details);
        if (details.frameId) globalThis.transport.reads++;
        return frame;
      };
    });
    const frameId = target.C.frameId;
    const id = await send('wait_for', { frameId, condition: 'navigation', timeoutMs: 12000 });
    await until(() => worker.evaluate(() => globalThis.transport.reads >= 2), 'subframe navigation watcher');
    const previous = child('C').url();
    await child('C').evaluate(() => location.reload());
    assert.equal((await result(id)).matched, true);
    assert.equal(child('C').url(), previous);
    assert.equal(await tab.title(), 'Frames');
  });

  for (const action of ['screenshot', 'type']) {
    await t.test('manual takeover during ' + action + ' does not replay the operation', async () => {
      const { nodes } = await run('read_page');
      await tab.evaluate(() => {
        const element = document.createElement('input');
        element.type = 'password';
        element.id = 'manual';
        document.body.append(element);
      });
      const args = action === 'screenshot' ? {} : { ref: nodes.find(n => n.name === 'Field').ref, text: 'not applied' };
      const pending = await send(action, args);
      if (action === 'screenshot') await approve('confirm');
      await popup.locator('[data-choice=resume]').waitFor();
      await tab.locator('#manual').evaluate(element => element.remove());
      await approve('resume');
      const answer = await result(pending);
      assert.equal(answer.tabId, opened.tabId);
      assert.equal(answer.manualStepCompleted, true);
      assert.equal(answer.readAgain, true);
      assert.equal(answer.screenshot, undefined);
      assert.equal(await tab.locator('input').inputValue(), '');
      assert.equal(await popup.locator('[data-choice=confirm]').count(), 0);
    });
  }
});
