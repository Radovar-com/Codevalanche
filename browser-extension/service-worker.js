import { decoder, encode } from './wire.js';
import { Rejection, alive, check } from './policy.js';
import { popup } from './consent.js';
import { browser } from './browser.js';

const sessions = new Map();
const stopped = new Set();
const family = /Edg\//.test(navigator.userAgent) ? 'edge' : navigator.brave ? 'brave' : 'chrome';
const host = 'com.codevalanche.browser' + (family === 'chrome' ? '' : '.' + family);
const app = { online: false, reason: 'offline', profile: '' };
let port, reconnectTimer, retry = 1000;
const ui = popup(sessions, () => app, send);
const tabs = browser(ui, stop, remember);

function remember() {
  const active = [...sessions.values()].map(s => ({
    token: s.token, tabs: [...s.tabs.values()].map(t => ({ id: t.id, group: t.group, created: t.created })),
  }));
  void chrome.storage.session.set({ active, stopped: [...stopped] });
}

const ready = Promise.all([ui.ready, chrome.storage.local.get('profile'),
  chrome.storage.session.get(['stopped', 'active'])]).then(async ([, stored, state]) => {
  app.profile = stored.profile ?? crypto.randomUUID();
  await chrome.storage.local.set({ profile: app.profile });
  for (const token of state.stopped ?? []) stopped.add(token);
  // A killed worker never resumes a partially completed action or reattaches.
  for (const interrupted of state.active ?? []) {
    stopped.add(interrupted.token);
    app.reason = 'interrupted';
    await Promise.allSettled(interrupted.tabs.map(t => tabs.cleanup(t)));
  }
  remember();
});

function send(message) {
  if (!app.online || !port) return;
  try { for (const part of encode(message)) port.postMessage(part); }
  catch { disconnect(port, 'offline'); }
}

function stop(s, notify = true) {
  if (s.signal.aborted) return;
  stopped.add(s.token);
  s.controller.abort();
  sessions.delete(s.id);
  if (notify) send({ type: 'stop', v: 1, session: s.id, token: s.token, id: s.current?.id ?? crypto.randomUUID() });
  tabs.release(s);
  remember();
  ui.refresh();
}

async function command(message) {
  const { session, id, token, action, task, args } = message;
  if (![session, token, id].every(x => typeof x === 'string' && x.length && x.length <= 512)) return;
  const envelope = { v: 1, session, id, token };
  let s = sessions.get(session);
  if (message.type === 'stop') {
    stopped.add(token);
    if (s?.token === token) stop(s, false);
    else remember();
    return;
  }
  if (message.type !== 'command') return;
  try {
    check(!stopped.has(token), 'stopped');
    if (action === 'start') {
      check(!s && ![...sessions.values()].some(t => t.token === token), 'session_already_active');
      const controller = new AbortController();
      const label = String(task || chrome.i18n.getMessage('task')).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 40);
      s = { id: session, label, controller, signal: controller.signal, token, tabs: new Map(),
        once: new Set(), origins: new Set(), prompts: new Map(), seen: new Set(), group: null, selected: null };
      sessions.set(session, s);
      app.reason = null;
      remember();
      ui.refresh();
    }
    check(s?.token === token, 'session_not_started');
    alive(s);
    check(!s.seen.has(id), 'duplicate_request');
    s.seen.add(id);
    check(!s.busy, 'busy');
    s.busy = true;
    s.current = envelope;
    s.deadline = Date.now() + 185000;
    try {
      const result = action === 'start' ? { started: true } : await tabs.execute(s, action, args ?? {});
      alive(s);
      send({ ...envelope, type: 'result', ok: true, result });
    } finally {
      s.current = null;
      s.busy = false;
    }
  } catch (error) {
    if (s?.signal.aborted) return;
    send({ ...envelope, type: 'result', ok: false,
      error: error instanceof Rejection ? error.message : 'browser_action_failed_do_not_retry_automatically' });
  }
}

function disconnect(nativePort, reason) {
  if (port !== nativePort) return;
  port = null;
  app.online = false;
  app.reason = sessions.size ? 'interrupted' : reason;
  for (const session of [...sessions.values()]) stop(session, false);
  nativePort?.disconnect();
  ui.refresh();
  if (reason === 'protocol_mismatch') return;
  clearTimeout(reconnectTimer);
  if (retry < 30000) reconnectTimer = setTimeout(connect, retry);
  else void chrome.alarms.create('reconnect', { when: Date.now() + retry });
  retry = Math.min(120000, retry * 2);
}

function connect() {
  if (port) return;
  clearTimeout(reconnectTimer);
  void chrome.alarms.clear('reconnect');
  const nativePort = chrome.runtime.connectNative(host);
  port = nativePort;
  const decode = decoder();
  nativePort.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message || '';
    disconnect(nativePort, /not found|forbidden|failed to start/i.test(reason) ? 'extension_missing' : 'offline');
  });
  nativePort.onMessage.addListener(part => {
    if (nativePort !== port) return;
    try {
      const data = decode(part);
      if (!data) return;
      if (!app.online) {
        if (data.type !== 'hello' || data.ok !== true) {
          disconnect(nativePort, ['protocol_mismatch', 'profile_connected'].includes(data.error) ? data.error : 'offline');
          return;
        }
        app.online = true;
        retry = 1000;
        if (app.reason !== 'interrupted') app.reason = null;
        ui.refresh();
      } else void command(data);
    } catch { disconnect(nativePort, 'protocol_mismatch'); }
  });
  nativePort.postMessage({ v: 1, type: 'hello', browser: family, profile: app.profile });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (sender.url === chrome.runtime.getURL('popup.html')) {
    ready.then(() => ui.handle(message, tabs.share, stop, connect)).then(respond, () => respond(false));
    return true;
  }
  // An isolated page script may only stop its own active tab.
  if (message?.type === 'stopPage' && sender.frameId === 0 && sender.tab) {
    tabs.stopPage(sender.tab, sender.documentId);
  }
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') void ready.then(connect); });
chrome.runtime.onStartup.addListener(() => void ready.then(connect));
void ready.then(connect);
