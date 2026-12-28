import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { launchFixture } from './fixture.mjs';

test('MV3 worker, isolated sessions, permissions, CDP and Stop in a temporary Chromium profile', { timeout: 180000 }, async t => {
  let redirected = 0;
  const local = createServer((request, response) => {
    const childOrigin = 'http://localhost:' + local.address().port;
    if (request.url === '/redirect') {
      response.writeHead(302, { location: childOrigin + '/destination' });
      return response.end();
    }
    if (request.url === '/destination') redirected++;
    response.setHeader('content-type', 'text/html');
    if (request.url === '/frame') {
      return response.end('<title>Frames</title><iframe src="' + childOrigin + '/sub"></iframe>');
    }
    if (request.url === '/sub') {
      return response.end('<p>Child</p><button onclick="this.textContent=&quot;Accepted&quot;">Child action</button>');
    }
    if (request.url === '/link') {
      return response.end('<title>Links</title><a target="_blank" href="/linked">New tab</a>');
    }
    if (request.url === '/dialog') {
      return response.end('<title>Dialog</title><button onclick="alert(1)">Dialog action</button>');
    }
    response.end('<title>Local page</title><p>Fixture</p><form><input aria-label="Search"><button type="button" onclick="document.querySelector(\'p\').textContent=\'Done\'">Send</button></form>');
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => local.close());
  const url = 'http://127.0.0.1:' + local.address().port + '/';
  const { context, worker, popup, send, result, approve } = await launchFixture(t);
  const personal = context.pages()[0];
  const personalUrl = personal.url();
  t.diagnostic('Chromium ' + context.browser().version());
  await result(await send('start'));
  const opened = await send('tab_open', { url });
  await approve('once');
  const first = await result(opened);
  assert.equal(first.title, 'Local page');
  const read = await result(await send('read_page'));
  const input = read.nodes.find(node => node.name === 'Search');
  const button = read.nodes.find(node => node.name === 'Send');
  assert.ok(input?.ref && button?.ref);
  const type = await send('type', { ref: input.ref, text: 'hello' });
  await approve('confirm');
  await result(type);
  const click = await send('click', { ref: button.ref });
  await approve('confirm');
  await result(click);
  assert.match((await result(await send('get_text'))).text, /Done/);
  const shot = await send('screenshot');
  await approve('confirm');
  assert.match((await result(shot)).screenshot.dataBase64, /^\/9j/);
  const second = { session: crypto.randomUUID(), token: crypto.randomUUID() };
  await result(await send('start', {}, second));
  assert.deepEqual((await result(await send('tabs_list', {}, second))).tabs, []);
  assert.equal(await result(await send('get_text', { tabId: first.tabId }, second), false), 'select_a_session_tab');
  await result(await send('tab_open', { url: url + 'link' }));
  const link = (await result(await send('read_page'))).nodes.find(node => node.role === 'link');
  const useLink = await send('click', { ref: link.ref });
  await approve('confirm');
  assert.equal((await result(useLink)).newTab?.url, url + 'linked');
  await result(await send('tab_open', { url: url + 'frame' }));
  const mainFrame = await result(await send('read_page'));
  const childFrame = mainFrame.frames[0].frameId;
  assert.ok(childFrame > 0);
  const readChild = await send('read_page', { frameId: childFrame });
  await approve('once');
  const childButton = (await result(readChild)).nodes.find(node => node.name === 'Child action');
  assert.ok(childButton.ref);
  const childClick = await send('click', { frameId: childFrame, ref: childButton.ref });
  await approve('confirm');
  await result(childClick);
  assert.match((await result(await send('get_text', { frameId: childFrame }))).text, /Accepted/);
  // Keep Playwright from automatically dismissing the site's alert.
  context.on('dialog', () => {});
  const openDialog = await send('tab_open', { url: url + 'dialog' });
  await approve('confirm');
  await result(openDialog);
  await context.pages().find(tab => tab.url() === url + 'dialog').bringToFront();
  const dialogRead = await result(await send('read_page'));
  const show = await send('click', { ref: dialogRead.nodes.find(node => node.role === 'button').ref });
  await approve('confirm');
  assert.equal((await result(show)).dialog, 'alert');
  const dismiss = await send('handle_dialog', { accept: true });
  await approve('confirm');
  assert.equal((await result(dismiss)).dialog, null);

  const redirect = await send('tab_open', { url: url + 'redirect' }, second);
  await approve('once');
  await approve('deny');
  assert.equal(await result(redirect, false), 'site_denied');
  assert.equal(redirected, 0);
  await result(await send('tab_select', { tabId: first.tabId }));
  const pending = await send('type', { ref: input.ref, text: 'should never be entered' });
  await popup.locator('[data-choice=confirm]').waitFor();
  await popup.locator('[data-stop]').first().click();
  assert.equal(await result(await send('read_page'), false), 'stopped');
  const target = context.pages().find(tab => tab.url() === url);
  assert.equal(await target.locator('input').inputValue(), 'hello');
  assert.equal(personal.url(), personalUrl);
  const stopped = await worker.evaluate(id => globalThis.transport.sent.some(m => m.id === id && m.type === 'stop'), pending);
  assert.equal(stopped, true);
});
