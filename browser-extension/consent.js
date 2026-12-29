import { Rejection, alive, check, permitted, web } from './policy.js';

export function popup(sessions, status, send) {
  const policies = Object.create(null);
  const pending = new Map();
  const ready = chrome.storage.local.get('policies').then(stored => Object.assign(policies, stored.policies));

  function refresh(open = false) {
    void chrome.action.setBadgeText({ text: pending.size ? '!' : sessions.size ? String(sessions.size) : '' });
    void chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
    if (open && chrome.action.openPopup) {
      void chrome.runtime.getContexts({ documentUrls: [chrome.runtime.getURL('popup.html')] })
        .then(contexts => contexts.length || chrome.action.openPopup()).catch(() => {});
    }
  }

  function notice(session, key) {
    if (session.notice !== key) {
      session.notice = key;
      refresh(true);
    }
  }

  function view() {
    return {
      ...status(), policies,
      tasks: [...sessions.values()].map(s => ({
        id: s.id, label: s.label, notice: s.notice, grants: [...s.once],
        requests: [...pending.values()].filter(p => p.session === s).map(p => p.request),
      })),
    };
  }

  function ask(session, question) {
    alive(session);
    const id = crypto.randomUUID();
    const request = { ...question, id };
    return new Promise((resolve, reject) => {
      const abort = () => finish('stopped');
      const timer = setTimeout(() => {
        finish('confirmation_timeout');
        notice(session, 'timeout');
      }, Math.min(question.manual ? 150000 : 90000, (session.deadline || Infinity) - Date.now()));
      function finish(error, choice) {
        clearTimeout(timer);
        session.signal.removeEventListener('abort', abort);
        pending.delete(id);
        refresh();
        if (error) reject(new Rejection(error));
        else resolve(choice);
      }
      pending.set(id, { session, request, finish });
      session.signal.addEventListener('abort', abort, { once: true });
      if (session.current) send({ ...session.current, type: 'pending', ...(question.manual ? { reason: 'login' } : {}) });
      refresh(true);
    });
  }

  async function policy(origin, choice) {
    check(['always', 'deny', 'remove'].includes(choice) && web(origin).origin === origin);
    for (const s of sessions.values()) s.once.delete(origin);
    if (choice === 'remove') delete policies[origin];
    else policies[origin] = choice;
    for (const p of pending.values()) {
      if (p.request.origin === origin) p.finish('permission_changed');
    }
    await chrome.storage.local.set({ policies: { ...policies } });
    refresh();
  }

  async function allow(session, url) {
    alive(session);
    const { origin } = web(url);
    session.origins.add(origin);
    if (permitted(session, policies, origin)) return origin;
    if (policies[origin] === 'deny') {
      notice(session, 'blocked');
      throw new Rejection('site_blocked');
    }
    if (!session.prompts.has(origin)) {
      const answer = ask(session, { site: true, origin }).then(async choice => {
        alive(session);
        if (choice === 'once') session.once.add(origin);
        else await policy(origin, choice);
        check(choice !== 'deny', 'site_denied');
        refresh();
      }).finally(() => session.prompts.delete(origin));
      session.prompts.set(origin, answer);
    }
    await session.prompts.get(origin);
    alive(session);
    check(permitted(session, policies, origin), 'site_blocked');
    return origin;
  }

  async function confirm(session, origin, action, details) {
    check(details.length <= 64000, 'review_too_large');
    const answer = await ask(session, { site: false, origin, action, details });
    alive(session);
    check(answer === 'confirm', 'action_denied');
    check(permitted(session, policies, origin), 'permission_changed');
  }

  async function handle(message, share, stop, connect) {
    await ready;
    const { type, id, session, origin, choice } = message;
    if (type === 'view') return view();
    if (type === 'answer') {
      const p = pending.get(id);
      check(p && (p.request.manual ? ['resume'] : p.request.site ? ['once', 'always', 'deny'] : ['confirm', 'deny']).includes(choice));
      p.finish(null, choice);
    } else if (type === 'policy') {
      check(Object.hasOwn(policies, origin));
      await policy(origin, choice);
    } else if (type === 'connect') {
      connect();
    } else {
      const current = sessions.get(session);
      check(current, 'stopped');
      if (type === 'stop') stop(current);
      if (type === 'forget') {
        current.once.delete(origin);
        refresh();
      }
      if (type === 'share') {
        if (current.busy) return false;
        current.deadline = null;
        current.busy = true;
        try {
          await share(current);
        } catch { notice(current, 'shareError'); }
        finally { current.busy = false; refresh(); }
      }
    }
    return true;
  }
  return { ready, refresh, notice, handle, allow, confirm,
    manual: (session, origin) => ask(session, { manual: true, origin }),
    allowed: (s, url) => permitted(s, policies, web(url).origin) };
}
