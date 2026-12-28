import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { launchFixture, until } from './fixture.mjs';

const fixture = String.raw`
<!doctype html>
<title>Local controls</title>
<style>
  body { margin: 0; min-height: 1500px; font: 16px system-ui; }
  button, input, select { font: inherit; margin: 6px; }
  #solid { position: absolute; background: #10b04a; left: 36px; top: 24px;
    margin: 0; width: 120px; height: 90px; border: 0; }
  #hover:hover { background-color: #0000ff; }
  section { padding-top: 135px; }
  #swatch { background: #e04020; width: 160px; height: 140px; margin: 0;
    position: absolute; left: 35px; top: 580px; }
</style>
<button id="solid" aria-label="Swatch" onclick="document.body.dataset.hit='yes'"></button>
<section>
  <button id="double" onclick="window.clicks++" ondblclick="window.doubles++">Double</button>
  <button id="hover" onmouseenter="document.body.dataset.enter='yes'">Hover</button>
  <button id="source" draggable="true">Pick up</button>
  <button id="sink">Drop here</button>
  <button id="ask" onclick="document.body.dataset.answer=confirm('Continue?')">Question</button>
  <button id="reply" onclick="document.body.dataset.reply=prompt('Favourite colour?')">Colour</button>
  <input id="typing" aria-label="Search">
  <select id="sort" aria-label="Sort"><option>Ascending</option><option>Descending</option></select>
  <p id="output">Waiting</p>
</section>
<div id="swatch"></div>
<script>
  window.clicks = window.doubles = 0;
  document.getElementById('source').ondragstart = e => e.dataTransfer.setData('text/plain', 'moved');
  document.getElementById('sink').ondragover = e => e.preventDefault();
  document.getElementById('sink').ondrop = e => { document.body.dataset.dropped = e.dataTransfer.getData('text/plain'); };
  document.getElementById('typing').addEventListener('keydown', e => { document.body.dataset.key = e.key; });
</script>`;

async function pixels(page, base64) {
  return page.evaluate(async data => {
    const image = new Image();
    image.src = 'data:image/jpeg;base64,' + data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return { width: image.width, height: image.height, center: Array.from(
      context.getImageData(image.width / 2, image.height / 2, 1, 1).data) };
  }, base64);
}

test('MV3 controls at high DPI on a local page', { timeout: 240000 }, async t => {
  let loads = 0;
  const slow = Promise.withResolvers();
  const local = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url === '/next') return response.end('<title>Next</title><p>Second page</p>');
    if (request.url === '/slow') return slow.resolve(response);
    if (request.url === '/') loads++;
    response.end(fixture);
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => local.close());
  const url = 'http://127.0.0.1:' + local.address().port + '/';
  const { context, worker, send, result, approve } = await launchFixture(t, {
    viewport: { width: 800, height: 600 }, deviceScaleFactor: 2,
  });
  context.on('dialog', () => {});
  const run = async (action, args = {}, choice) => {
    const id = await send(action, args);
    if (choice) await approve(choice);
    return result(id);
  };
  const act = (action, args) => run(action, args, 'confirm');
  await run('start');
  const opened = await run('tab_open', { url }, 'once');
  const tab = context.pages().find(p => p.url() === url);
  await tab.bringToFront();
  await worker.evaluate(id => chrome.tabs.setZoom(id, 1.25), opened.tabId);
  const zoom = await worker.evaluate(id => chrome.tabs.getZoom(id), opened.tabId);
  await tab.waitForFunction(() => innerWidth < 700);
  const dpr = await tab.evaluate(() => devicePixelRatio);
  t.diagnostic('Chromium ' + context.browser().version() + ', zoom ' + zoom + ', DPR ' + dpr);
  assert.ok(dpr > 1 && Math.abs(zoom - 1.25) < 0.01);
  const nodes = (await run('read_page', { interactiveOnly: true })).nodes;
  const ref = name => nodes.find(n => n.name === name).ref;

  await t.test('CSS coordinates, selected region and full page', async () => {
    await act('click', { x: 90, y: 58 });
    assert.equal(await tab.locator('body').getAttribute('data-hit'), 'yes');
    const capture = await act('screenshot', { x: 60, y: 50, width: 42, height: 22 });
    const first = await pixels(tab, capture.screenshot.dataBase64);
    t.diagnostic('42 x 22 CSS crop at zoom ' + zoom + ' = ' + first.width + ' x ' + first.height);
    assert.ok(Math.abs(first.width / first.height - 42 / 22) < 0.08);
    assert.ok(first.center[1] > 145 && first.center[0] < 60, JSON.stringify(first));
    await run('scroll', { deltaY: 500, deltaX: 0 });
    const y = await tab.evaluate(() => scrollY);
    assert.ok(Math.abs(y - 500) < 2);
    const crop = await act('screenshot', { x: 50, y: 110, width: 50, height: 50 });
    const second = await pixels(tab, crop.screenshot.dataBase64);
    assert.ok(second.center[0] > 180 && second.center[1] < 90, JSON.stringify(second));
    const full = await act('screenshot', { fullPage: true });
    assert.ok(full.cssClip.height >= 1500);
    const whole = await pixels(tab, full.screenshot.dataBase64);
    assert.ok(whole.height > whole.width && whole.height > first.height);
  });
  await run('scroll', { deltaY: -2000 });
  await t.test('double click, hover, HTML drop, key and select', async () => {
    await act('double_click', { ref: ref('Double') });
    assert.deepEqual(await tab.evaluate(() => [window.clicks, window.doubles]), [2, 1]);
    await act('hover', { ref: ref('Hover') });
    assert.equal(await tab.locator('body').getAttribute('data-enter'), 'yes');
    const cssHover = await tab.locator('#hover').evaluate(el => el.matches(':hover'));
    assert.equal(cssHover, true, 'actual CSS hover state');
    await act('drag', { ref: ref('Pick up'), toRef: ref('Drop here') });
    assert.equal(await tab.locator('body').getAttribute('data-dropped'), 'moved');
    await act('press_key', { ref: ref('Search'), key: 'Enter' });
    assert.equal(await tab.locator('body').getAttribute('data-key'), 'Enter');
    await act('select_option', { ref: ref('Sort'), value: 'Descending' });
    assert.equal(await tab.locator('#sort').inputValue(), 'Descending');
  });
  await t.test('find, text, element visibility, timeout and network idle', async () => {
    assert.equal((await run('find', { text: 'pick up' })).nodes[0].ref, ref('Pick up'));
    assert.equal((await run('get_text', { ref: ref('Pick up') })).text, 'Pick up');
    const awaiting = await send('wait_for', { condition: 'text', text: 'Ready to go', timeoutMs: 12000 });
    await tab.locator('#output').evaluate(el => { el.textContent = 'Ready to go'; });
    assert.equal((await result(awaiting)).matched, true);
    await tab.locator('#double').evaluate(el => { el.hidden = true; });
    const visible = await send('wait_for', { condition: 'element', ref: ref('Double'), timeoutMs: 12000 });
    assert.equal(await result(await send('tabs_list'), false), 'busy');
    await tab.locator('#double').evaluate(el => { el.hidden = false; });
    assert.equal((await result(visible)).matched, true);
    const missing = await send('wait_for', { condition: 'text', text: 'never present', timeoutMs: 150 });
    assert.equal(await result(missing, false), 'wait_timeout');
    await tab.evaluate(() => { void fetch('/slow').then(r => r.text()).then(text => { document.body.dataset.net = text; }); });
    const response = await slow.promise;
    const idle = await send('wait_for', { condition: 'network_idle', timeoutMs: 12000 });
    assert.equal(await result(await send('tabs_list'), false), 'busy');
    response.end('ready');
    assert.equal((await result(idle)).matched, true);
    assert.equal(await tab.locator('body').getAttribute('data-net'), 'ready');
  });
  await t.test('reject a confirm dialog and accept a prompt', async () => {
    assert.equal((await act('click', { ref: ref('Question') })).dialog, 'confirm');
    assert.equal((await act('handle_dialog', { accept: false })).dialog, null);
    assert.equal(await tab.locator('body').getAttribute('data-answer'), 'false');
    assert.equal((await act('click', { ref: ref('Colour') })).dialog, 'prompt');
    assert.equal((await act('handle_dialog', { accept: true, text: 'teal' })).dialog, null);
    assert.equal(await tab.locator('body').getAttribute('data-reply'), 'teal');
  });
  await t.test('wait for navigation, back, forward, navigate and reload', async () => {
    // Observe the actual top-frame read during wait_for without replacing its response.
    await worker.evaluate(() => {
      const original = chrome.webNavigation.getFrame.bind(chrome.webNavigation);
      globalThis.transport.frameReads = 0;
      chrome.webNavigation.getFrame = async details => {
        const frame = await original(details);
        globalThis.transport.frameReads++;
        return frame;
      };
    });
    const navigation = await send('wait_for', { condition: 'navigation', timeoutMs: 12000 });
    await until(() => worker.evaluate(() => globalThis.transport.frameReads >= 3), 'navigation watcher ready');
    await tab.goto(url + 'next');
    assert.equal((await result(navigation)).title, 'Next');
    assert.equal((await act('back')).title, 'Local controls');
    assert.equal((await act('forward')).title, 'Next');
    assert.equal((await run('navigate', { url })).title, 'Local controls');
    const before = loads;
    assert.equal((await act('reload')).title, 'Local controls');
    assert.ok(loads > before);
    assert.equal((await act('tab_close', { tabId: opened.tabId })).closed, true);
    assert.deepEqual((await run('tabs_list')).tabs, []);
  });
});
