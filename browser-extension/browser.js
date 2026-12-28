import { Rejection, alive, check, pause, publicUrl, reviewDestination, web } from './policy.js';
import { debuggerFor } from './cdp.js';
import { mark } from './mark.js';
import { page } from './page.js';
import { interact } from './actions.js';

export function browser(ui, stop, remember) {
  const claimed = new Map();
  const cdp = debuggerFor(id => claimed.get(id), ui, stop);
  const indicator = (t, mode) => chrome.scripting.executeScript({
    target: t.documentId ? { tabId: t.id, documentIds: [t.documentId] } : { tabId: t.id },
    func: mark, args: [mode],
  });

  async function cleanup(t) {
    if (claimed.has(t.id)) return;
    if (t.pending?.size) {
      await chrome.debugger.sendCommand({ tabId: t.id }, 'Page.stopLoading').catch(() => {});
    }
    if (t.attached !== false) await cdp.detach(t);
    const tab = await chrome.tabs.get(t.id);
    if (tab.groupId !== t.group || claimed.has(t.id)) return;
    const frame = await chrome.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
    if (frame?.url === 'about:blank' && t.created && !tab.pendingUrl) {
      await chrome.tabs.remove(t.id);
    } else {
      await indicator(t, 'remove').catch(() => {});
      // A shared tab was ungrouped before the user chose it. Leave it open,
      // and restore it so it can be chosen in a later task.
      if (!t.created && t.group !== -1 && !claimed.has(t.id) && (await chrome.tabs.get(t.id)).groupId === t.group) {
        await chrome.tabs.ungroup(t.id);
      }
    }
  }

  function forget(t) {
    const s = t.session;
    s.tabs.delete(t.id);
    claimed.delete(t.id);
    if (s.selected === t.id) s.selected = s.tabs.keys().next().value ?? null;
    if (!s.tabs.size) s.group = null;
    remember();
  }

  function release(session) {
    for (const t of session.tabs.values()) {
      forget(t);
      void cleanup(t).catch(() => {});
    }
  }

  function stopPage(tab, doc) {
    const t = claimed.get(tab.id);
    if (t && tab.groupId === t.group && t.documentId === doc) stop(t.session);
  }

  chrome.tabs.onRemoved.addListener(id => {
    const t = claimed.get(id);
    if (t) forget(t);
  });
  chrome.tabs.onUpdated.addListener((id, change) => {
    const t = claimed.get(id);
    if (!t) return;
    if (change.groupId !== undefined && change.groupId !== t.group) {
      forget(t);
      void cdp.detach(t);
      void indicator(t, 'remove').catch(() => {});
    }
  });

  // Only a new target emitted by a recent, confirmed action in this
  // document can be attributed to it. Never enumerate the user's tabs.
  chrome.webNavigation.onCreatedNavigationTarget.addListener(event => {
    const source = claimed.get(event.sourceTabId);
    const capture = source?.capture;
    if (!capture || capture.frameId !== event.sourceFrameId) return;
    if (!capture.url || event.url !== capture.url || capture.next) {
      capture.unmanaged = true;
      return;
    }
    const s = source.session;
    capture.next = (async () => {
      await own(source);
      check(ui.allowed(s, event.url), 'site_blocked');
      const tab = await chrome.tabs.get(event.tabId);
      const target = tab.pendingUrl || tab.url;
      check(target && ui.allowed(s, target), 'site_blocked');
      const child = await claim(s, tab, true);
      return settled(child);
    })().catch(() => ({ unmanaged: true }));
  });

  async function own(t) {
    alive(t.session);
    check(claimed.get(t.id) === t, 'not_in_session');
    const tab = await chrome.tabs.get(t.id);
    alive(t.session);
    check(tab.groupId === t.group && claimed.get(t.id) === t, 'not_in_session');
    return tab;
  }

  async function claim(s, tab, created) {
    const grouped = created && s.group !== null && tab.groupId === s.group;
    check(!claimed.has(tab.id) && !tab.incognito && !tab.pinned && (tab.groupId === -1 || grouped), 'tab_unavailable');
    const t = {
      session: s, id: tab.id, scope: crypto.randomUUID(), group: tab.groupId, created, attached: false,
      revision: 0, pending: new Set(), inflight: new Map(), changed: Date.now(), network: [], console: [],
      contexts: new Map(), activity: new Map(),
    };
    try {
      alive(s);
      if (!grouped) {
        t.group = await chrome.tabs.group({ tabIds: [tab.id], ...(s.group === null ? {} : { groupId: s.group }) });
      }
      alive(s);
      if (s.group === null) {
        await chrome.tabGroups.update(t.group, { title: 'Codevalanche · ' + s.label, color: 'cyan' });
        s.group = t.group;
      }
      alive(s);
      claimed.set(t.id, t);
      s.tabs.set(t.id, t);
      s.selected = t.id;
      remember();
      await own(t);
      await cdp.attach(t);
      return t;
    } catch (error) {
      // Stop can arrive between tabs.create, grouping and debugger attachment.
      if (claimed.get(t.id) === t) forget(t);
      await cleanup(t).catch(() => {});
      throw error;
    }
  }

  async function current(t) {
    const tab = await own(t);
    const frame = await chrome.webNavigation.getFrame({ tabId: t.id, frameId: 0 });
    check(frame?.url && !tab.pendingUrl, 'navigation_pending');
    const origin = await ui.allow(t.session, frame.url);
    const checked = await own(t);
    check(checked.url === frame.url && !checked.pendingUrl && ui.allowed(t.session, frame.url), 'page_changed_read_again');
    t.documentId = frame.documentId;
    t.origin = origin;
    if (!t.dialog) await indicator(t, 'show');
    alive(t.session);
    return { tabId: t.id, url: publicUrl(frame.url), title: (checked.title || '').slice(0, 512),
      dialog: t.dialog?.type ?? null };
  }

  async function settled(t, requireChange = false, before = t.revision) {
    const deadline = Date.now() + 20000;
    do {
      await pause(t.session, 80);
      check(!t.failure, t.failure);
      if (t.dialog) return { tabId: t.id, dialog: t.dialog.type };
      const tab = await own(t);
      if (t.pending.size) continue;
      if (tab.status === 'complete' && tab.url && !tab.pendingUrl &&
          (!requireChange || before !== t.revision || tab.url !== t.priorUrl)) {
        return current(t);
      }
    } while (Date.now() < deadline);
    throw new Rejection('navigation_timeout_do_not_retry_automatically');
  }

  async function share(s) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    check(tab?.url && !tab.pendingUrl && !tab.pinned && !tab.incognito && tab.groupId === -1);
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    check(frame?.url === tab.url && frame.documentId);
    await ui.allow(s, tab.url);
    const checked = await chrome.tabs.get(tab.id);
    const latest = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    check(latest?.documentId === frame.documentId && checked.url === tab.url && checked.active && !checked.pendingUrl);
    const t = await claim(s, checked, false);
    try {
      const now = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
      check(now?.documentId === frame.documentId, 'page_changed_read_again');
      await current(t);
      if (s.notice === 'shareError') s.notice = null;
    } catch (error) {
      if (claimed.get(t.id) === t) forget(t);
      await cleanup(t).catch(() => {});
      throw error;
    }
  }

  async function manualStep(t, action, args) {
    const s = t.session;
    // Keep the command pending and its session busy. No other session waits
    // for this one, and neither credentials nor login events pass through CDP.
    await cdp.detach(t);
    t.scope = crypto.randomUUID();
    t.inflight.clear();
    t.network.length = t.console.length = 0;
    try {
      while (true) {
        await own(t);
        check(Date.now() < s.deadline, 'confirmation_timeout');
        await ui.manual(s, t.origin);
        t.dialog = null;
        const info = await current(t);
        const tab = await own(t);
        const [inspection] = await chrome.scripting.executeScript({
          target: { tabId: t.id, documentIds: [t.documentId] },
          func: page, args: ['inspect', 'resume', {}, tab.url, null, t.scope],
        });
        if (inspection?.result?.error === 'user_takeover_required') continue;
        check(inspection?.result && !inspection.result.error, 'page_changed_read_again');
        const latest = await own(t);
        check(!latest.pendingUrl && tab.url === latest.url && ui.allowed(s, latest.url), 'page_changed_read_again');
        await cdp.attach(t);
        // Only a fresh read of the main document can be repeated safely.
        if (!args.frameId && !args.ref && ['read_page', 'get_text'].includes(action)) {
          return execute(s, action, args);
        }
        return { ...info, manualStepCompleted: true, readAgain: true, untrusted: true };
      }
    } catch (error) {
      stop(s);
      throw error;
    }
  }

  async function destination(s, action, url) {
    const u = web(url);
    const origin = await ui.allow(s, u.href);
    if (reviewDestination(s, u)) {
      await ui.confirm(s, origin, action, u.href);
    }
    return u.href;
  }

  async function execute(s, action, args) {
    alive(s);
    if (action === 'tabs_list' || action === 'browser_status') {
      const tabs = [];
      for (const t of s.tabs.values()) {
        const tab = await own(t);
        if (tab.url && !tab.pendingUrl && ui.allowed(s, tab.url)) {
          tabs.push({ tabId: t.id, title: tab.title?.slice(0, 512), url: publicUrl(tab.url) });
        } else tabs.push({ tabId: t.id, restricted: true });
      }
      return { tabs, selected: s.selected, untrusted: true };
    }
    if (action === 'tab_open') {
      const url = await destination(s, action, args.url);
      alive(s);
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      const t = await claim(s, tab, true);
      t.priorUrl = 'about:blank';
      const rev = t.revision;
      await own(t);
      check(ui.allowed(s, url), 'permission_changed');
      await chrome.tabs.update(t.id, { url });
      return { ...await settled(t, true, rev), untrusted: true };
    }
    const t = s.tabs.get(args.tabId ?? s.selected);
    check(t, 'select_a_session_tab');
    t.failure = null;
    const before = await current(t);
    if (action === 'tab_select') {
      s.selected = t.id;
      return { ...before, untrusted: true };
    }
    if (action === 'tab_close') {
      check(t.created, 'cannot_close_personal_tab');
      await ui.confirm(s, t.origin, action, before.url);
      const tab = await own(t);
      check(!tab.pendingUrl && publicUrl(tab.url) === before.url, 'page_changed_read_again');
      await chrome.tabs.remove(t.id);
      if (s.tabs.has(t.id)) forget(t);
      return { closed: true };
    }
    check(t.attached, 'detached');
    check(!t.dialog || action === 'handle_dialog', 'dialog_open');
    const doc = t.documentId;
    const rev = t.revision;
    const guard = async () => {
      const tab = await own(t);
      check(t.attached && t.revision === rev && t.documentId === doc && !tab.pendingUrl &&
        ui.allowed(s, tab.url) && web(tab.url).origin === t.origin, 'page_changed_read_again');
    };
    if (['navigate', 'back', 'forward', 'reload'].includes(action)) {
      const url = action === 'navigate' ? await destination(s, action, args.url) : null;
      if (!url) await ui.confirm(s, t.origin, action, before.url);
      await guard();
      t.priorUrl = (await own(t)).url;
      if (url) await chrome.tabs.update(t.id, { url });
      if (action === 'back') await chrome.tabs.goBack(t.id);
      if (action === 'forward') await chrome.tabs.goForward(t.id);
      if (action === 'reload') await chrome.tabs.reload(t.id);
      return { ...await settled(t, true, rev), untrusted: true };
    }
    try {
      const result = await interact(t, action, args, { ui, cdp, guard, indicator });
      const after = result.changed ? await settled(t) : before;
      if (t.capture?.next) result.newTab = await t.capture.next;
      else if (t.capture?.unmanaged) result.newTab = { unmanaged: true };
      return { ...after, ...result, untrusted: true };
    } catch (error) {
      if (error instanceof Rejection && error.message === 'user_takeover_required') {
        return manualStep(t, action, args);
      }
      throw error;
    } finally { t.capture = null; }
  }

  return { execute, cleanup, share, stopPage, release };
}
