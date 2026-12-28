import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

export async function until(fn, label, timeout = 30000) {
  let value;
  await expect.poll(async () => {
    value = await fn();
    return !!value;
  }, { message: label, timeout }).toBe(true);
  return value;
}

// Real Chrome extension APIs, one isolated temporary browser profile. Replace
// only the native port in the disposable fixture, never in the store package.
const fixture = String.raw`
const sent = [];
let receive;
let lost;
globalThis.transport = { boot: crypto.randomUUID(), sent, command: m => receive(m), disconnect: () => lost() };
chrome.runtime.connectNative = name => ({
  onDisconnect: { addListener(fn) { lost = fn; } }, onMessage: { addListener(fn) { receive = fn; } },
  disconnect() {},
  postMessage(data) {
    sent.push(data);
    if (data.type === 'hello') receive({ v: 1, type: 'hello', ok: true });
  }
});
`;

export async function launchFixture(t, viewportOptions = {}) {
  const base = fileURLToPath(new URL('../', import.meta.url));
  const prefix = join(base, 'tests', 'scratch-');
  const temp = await mkdtemp(prefix);
  let context;
  t.after(async () => {
    await context?.close();
    if (temp.startsWith(prefix) && temp.length === prefix.length + 6) await rm(temp, { recursive: true });
  });
  const dir = join(temp, 'extension');
  await mkdir(dir);
  for (const name of await readdir(base)) {
    if (name === '_locales' || /\.(json|html|css|js|png)$/.test(name)) {
      await cp(join(base, name), join(dir, name), { recursive: true });
    }
  }
  await writeFile(join(dir, 'fixture.js'), fixture);
  const workerPath = join(dir, 'service-worker.js');
  const source = await readFile(workerPath, 'utf8');
  await writeFile(workerPath, "import './fixture.js';\n" + source);
  context = await chromium.launchPersistentContext('', {
    ...viewportOptions, channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const popup = await context.newPage();
  await popup.goto(worker.url().replace('service-worker.js', 'popup.html'));
  await popup.locator('#status.online').waitFor();
  const profile = await worker.evaluate(() => globalThis.transport.sent.find(m => m.type === 'hello').profile);
  assert.ok((await popup.locator('#profile').innerText()).includes(profile.slice(0, 8)));
  const session = crypto.randomUUID();
  const token = crypto.randomUUID();
  let n = 0;
  async function send(action, args = {}, other = {}) {
    const id = String(++n);
    await worker.evaluate(m => globalThis.transport.command(m),
      { v: 1, type: 'command', id, session, token, task: 'Fixture', action, args, ...other });
    return id;
  }
  async function result(id, ok = true) {
    const m = await until(() => worker.evaluate(id =>
      globalThis.transport.sent.find(m => m.id === id && m.type === 'result'), id), 'command ' + id);
    assert.equal(m.ok, ok, m.error);
    return ok ? m.result : m.error;
  }
  const approve = async choice => popup.locator('[data-choice=' + choice + ']').click({ timeout: 30000 });
  return { context, worker, popup, profile, session, token, send, result, approve };
}
