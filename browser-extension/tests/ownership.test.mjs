import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { launchFixture, until } from './fixture.mjs';

test('existing tab opt-in, manual sign-in, revocation and worker recovery', { timeout: 240000 }, async t => {
  const local = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url === '/login') {
      return response.end('<title>Sign in</title><input type="password" aria-label="Private login"><a href="/account">Complete local demo</a>');
    }
    const label = request.url === '/account' ? 'Mock account' : 'Private fixture';
    response.end('<title>' + label + '</title><p>' + label + '</p><input aria-label="Query">');
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => local.close());
  const url = 'http://127.0.0.1:' + local.address().port;
  const { context, worker, popup, profile, send, result, approve } = await launchFixture(t);
  const scope = () => ({ session: crypto.randomUUID(), token: crypto.randomUUID() });
  const other = scope();
  const personal = context.pages()[0];
  await personal.goto(url + '/private');
  const account = await context.newPage();
  await account.goto(url + '/login');
  const tabAt = page => worker.evaluate(async url => (await chrome.tabs.query({ url }))[0], page.url());
  const privateId = (await tabAt(personal)).id;
  const sharedId = (await tabAt(account)).id;
  const attached = tabId => worker.evaluate(async id => {
    try {
      await chrome.debugger.sendCommand({ tabId: id }, 'Page.getLayoutMetrics');
      return true;
    } catch { return false; }
  }, tabId);
  const plain = id => worker.evaluate(async id => (await chrome.tabs.get(id)).groupId === -1, id);
  const select = async () => {
    await account.bringToFront();
    await popup.locator('[data-share]').first().click();
  };
  await result(await send('start'));
  await result(await send('start', {}, other));
  for (const action of ['tab_select','tab_close','get_text','screenshot','navigate']) {
    assert.equal(await result(await send(action, { tabId: privateId, url: url + '/login' }), false), 'select_a_session_tab');
  }
  assert.equal(await plain(privateId), true);
  assert.equal(await plain(sharedId), true);
  await select();
  await popup.locator('[data-choice=once]').waitFor();
  // Switching documents before consent must not silently share the replacement.
  await account.reload();
  await approve('once');
  await popup.locator('.notice').first().waitFor();
  assert.equal(await plain(sharedId), true);
  await select();
  await until(async () => !(await plain(sharedId)), 'user-selected tab group');
  const list = await until(async () => {
    const value = await worker.evaluate(async () => chrome.storage.session.get('active'));
    return value.active.some(s => s.tabs.length);
  }, 'session ownership');
  assert.equal(list, true);
  const shared = await until(async () => {
    const id = await send('tabs_list');
    const reply = await worker.evaluate(id => globalThis.transport.sent.find(m => m.id === id && m.type === 'result'), id);
    if (reply?.error === 'busy') return null;
    return result(id);
  }, 'share completion');
  assert.deepEqual(shared.tabs.map(tab => tab.tabId), [sharedId]);
  assert.equal(await result(await send('tab_close', { tabId: sharedId }), false), 'cannot_close_personal_tab');
  assert.equal(await result(await send('get_text', { tabId: sharedId }, other), false), 'select_a_session_tab');
  t.diagnostic('PASS opt-in, document switch, session ownership and no close of personal tab');

  const pending = await send('read_page', { tabId: sharedId });
  const resume = popup.locator('[data-choice=resume]');
  await resume.waitFor();
  const messages = () => worker.evaluate(() => globalThis.transport.sent);
  const waiting = (await messages()).find(m => m.id === pending && m.type === 'pending');
  assert.equal(waiting.reason, 'login');
  assert.equal(await attached(sharedId), false);
  assert.doesNotMatch(JSON.stringify(await messages()), /Private login/);
  assert.equal(await result(await send('tab_open', { url: url + '/account' }), false), 'busy');
  assert.deepEqual((await result(await send('tabs_list', {}, other))).tabs, []);
  // No password or account data is used. A person leaves the simulated form.
  await account.locator('a').click();
  await account.waitForURL(url + '/account');
  assert.equal((await messages()).some(m => m.id === pending && m.type === 'result'), false);
  await resume.click();
  const restored = await result(pending);
  assert.equal(restored.title, 'Mock account');
  assert.equal(await attached(sharedId), true);
  assert.equal(await popup.locator('.notice').count(), 0);
  assert.equal(restored.nodes.some(node => node.name === 'Query'), true);
  assert.doesNotMatch(JSON.stringify(restored), /Private login/);
  t.diagnostic('PASS explicit resume after local manual login; second session remained available');

  const ref = restored.nodes.find(node => node.name === 'Query').ref;
  const edit = await send('type', { ref, text: 'blocked' });
  await popup.locator('[data-choice=confirm]').waitFor();
  await worker.evaluate(id => chrome.tabs.ungroup(id), sharedId);
  await until(() => plain(sharedId), 'ungroup');
  await approve('confirm');
  assert.match(await result(edit, false), /not_in_session|page_changed/);
  assert.equal(await account.locator('input').inputValue(), '');
  assert.equal(await result(await send('get_text', { tabId: sharedId }), false), 'select_a_session_tab');
  await select();
  await until(async () => !(await plain(sharedId)), 're-share');
  await popup.locator('[data-stop]').first().click();
  await until(() => plain(sharedId), 'ungroup on stop');
  assert.equal(await result(await send('tabs_list'), false), 'stopped');
  assert.equal(await account.title(), 'Mock account');
  t.diagnostic('PASS moving a tab out revokes the outstanding edit; Stop restores shared tab');

  const opening = await send('tab_open', { url: url + '/account' }, other);
  await approve('always');
  const live = await result(opening);
  const liveRead = await result(await send('read_page', {}, other));
  const liveRef = liveRead.nodes.find(node => node.name === 'Query').ref;
  await send('type', { ref: liveRef, text: 'never replay' }, other);
  await popup.locator('[data-choice=confirm]').waitFor();
  const originalBoot = await worker.evaluate(() => globalThis.transport.boot);
  const cdp = await context.newCDPSession(popup);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const target = targetInfos.find(row => row.type === 'service_worker' && row.url === worker.url());
  assert.ok(target, 'isolated extension worker target');
  await cdp.send('Target.closeTarget', { targetId: target.targetId });
  await until(async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return !targetInfos.some(info => info.targetId === target.targetId);
  }, 'original worker terminated');
  await popup.reload();
  await popup.locator('#status.online').waitFor();
  assert.notEqual(await worker.evaluate(() => globalThis.transport.boot), originalBoot);
  assert.equal((await messages()).find(m => m.type === 'hello').profile, profile);
  assert.equal(await result(await send('tabs_list', {}, other), false), 'stopped');
  assert.equal(await popup.locator('[data-choice=confirm]').count(), 0);
  assert.ok((await popup.locator('#diagnosis').innerText()).trim().length);
  assert.equal((await worker.evaluate(id => chrome.tabs.get(id), live.tabId)).url, url + '/account');
  const newScope = scope();
  await result(await send('start', {}, newScope));
  assert.deepEqual((await result(await send('tabs_list', {}, newScope))).tabs, []);
  const fresh = await result(await send('tab_open', { url: url + '/account' }, newScope));
  assert.notEqual(fresh.tabId, live.tabId);
  assert.equal(await personal.title(), 'Private fixture');
  assert.equal(await plain(privateId), true);
  for (const tab of context.pages().filter(tab => tab.url() === url + '/account')) {
    assert.equal(await tab.locator('input').inputValue(), '');
  }
  t.diagnostic('PASS service worker restart, retained profile and permanent site decision, no queued action replay');

  const suspended = await result(await send('tab_open', { url: url + '/login' }, newScope));
  await send('get_text', { tabId: suspended.tabId }, newScope);
  await resume.waitFor();
  await send('stop', {}, { ...newScope, type: 'stop' });
  await resume.waitFor({ state: 'detached' });
  assert.equal(await result(await send('read_page', {}, newScope), false), 'stopped');
  await until(async () => !(await attached(fresh.tabId)), 'detach all session tabs on Stop');
  const disconnected = scope();
  await result(await send('start', {}, disconnected));
  const disconnectedTab = await result(await send('tab_open', { url: url + '/account' }, disconnected));
  const pendingRef = (await result(await send('read_page', {}, disconnected))).nodes.find(n => n.name === 'Query').ref;
  await send('type', { ref: pendingRef, text: 'do not replay' }, disconnected);
  await popup.locator('[data-choice=confirm]').waitFor();
  await worker.evaluate(() => globalThis.transport.disconnect());
  await until(async () => (await messages()).filter(m => m.type === 'hello').length === 2, 'automatic reconnect');
  await popup.locator('#status.online').waitFor();
  assert.equal(await popup.locator('[data-choice=confirm]').count(), 0);
  assert.equal(await result(await send('tabs_list', {}, disconnected), false), 'stopped');
  await until(async () => !(await attached(disconnectedTab.tabId)), 'detach after host is lost');
  assert.equal((await messages()).filter(m => m.type === 'hello').at(-1).profile, profile);
  for (const tab of context.pages().filter(tab => tab.url() === url + '/account')) {
    assert.equal(await tab.locator('input').inputValue(), '');
  }
  t.diagnostic('PASS Stop during manual step, detach and no replay after native port disconnect');
});
