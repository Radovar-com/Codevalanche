import { Rejection, alive, check, web } from './policy.js';

const autoAttach = {
  autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  filter: [{ type: 'iframe', exclude: false }],
};
const documents = { patterns: [
  { urlPattern: '*', resourceType: 'Document', requestStage: 'Request' },
  { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
] };

function push(list, entry) {
  list.push(entry);
  if (list.length > 100) list.shift();
}

export function debuggerFor(find, ui, stop) {
  function run(t, name, params = {}, source = { tabId: t.id }) {
    alive(t.session);
    check(t.attached && find(t.id) === t, 'detached');
    return chrome.debugger.sendCommand(source, name, params);
  }

  async function attach(t) {
    alive(t.session);
    if (t.attached) return;
    try {
      await chrome.debugger.attach({ tabId: t.id }, '1.3');
      if (t.session.signal.aborted || find(t.id) !== t) {
        await chrome.debugger.detach({ tabId: t.id });
        throw new Rejection('stopped');
      }
      t.attached = true;
      t.contexts.clear();
      t.activity.clear();
      const { frameTree } = await run(t, 'Page.getFrameTree');
      t.frame = frameTree.frame.id;
      await run(t, 'Page.enable');
      await run(t, 'Network.enable', { maxPostDataSize: 0 });
      await run(t, 'Runtime.enable');
      await run(t, 'Target.setAutoAttach', autoAttach);
      await run(t, 'Fetch.enable', documents);
    } catch (error) {
      if (t.attached) void detach(t);
      throw new Rejection(error instanceof Rejection ? error.message : 'debugger_unavailable_or_page_protected');
    }
  }

  function detach(t) {
    t.attached = false;
    return chrome.debugger.detach({ tabId: t.id }).catch(() => {});
  }

  async function paused(t, params) {
    const { requestId } = params;
    t.pending.add(requestId);
    try {
      if (params.frameId === t.frame) {
        const url = web(params.request.url);
        const origin = await ui.allow(t.session, url.href);
        if (params.responseStatusCode) {
          const contentType = params.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
          const attachment = params.responseHeaders?.some(h =>
            h.name.toLowerCase() === 'content-disposition' && /attachment/i.test(h.value));
          if (attachment || (contentType && !/^(?:text\/|image\/|application\/(?:json|xhtml\+xml|xml))/i.test(contentType))) {
            await ui.confirm(t.session, origin, 'download', url.href);
          }
        } else if (t.origin && t.origin !== origin) {
          await ui.confirm(t.session, origin, 'redirect', url.href);
        }
        check(ui.allowed(t.session, url.href), 'site_blocked');
        t.origin = origin;
      }
      await run(t, 'Fetch.continueRequest', { requestId });
    } catch (error) {
      t.failure = error instanceof Rejection ? error.message : 'navigation_blocked';
      if (t.attached) {
        await chrome.debugger.sendCommand({ tabId: t.id }, 'Fetch.failRequest', {
          requestId, errorReason: 'BlockedByClient',
        }).catch(() => {});
      }
    } finally { t.pending.delete(requestId); }
  }

  chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    const t = find(tabId);
    if (!t) return;
    t.attached = false;
    if (reason === 'canceled_by_user') stop(t.session);
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    const t = find(source.tabId);
    if (!t?.attached || t.session.signal.aborted) return;
    switch (method) {
      case 'Target.attachedToTarget': {
        if (params.targetInfo.type !== 'iframe') break;
        const child = { tabId: t.id, sessionId: params.sessionId };
        void run(t, 'Target.setAutoAttach', autoAttach, child).catch(() => {});
        void run(t, 'Page.enable', {}, child).catch(() => {});
        void run(t, 'Network.enable', { maxPostDataSize: 0 }, child).catch(() => {});
        void run(t, 'Runtime.enable', {}, child).catch(() => {});
        break;
      }
      case 'Target.detachedFromTarget': {
        for (const [id, ctx] of t.contexts) {
          if (ctx.source.sessionId === params.sessionId) t.contexts.delete(id);
        }
        for (const [id, request] of t.inflight) {
          if (request.sessionId === params.sessionId) t.inflight.delete(id);
        }
        break;
      }
      case 'Runtime.executionContextCreated': {
        const { origin, auxData, id } = params.context;
        if (origin === chrome.runtime.getURL('').slice(0, -1) && auxData?.type === 'isolated' && auxData.frameId) {
          t.contexts.set((source.sessionId ?? '') + ':' + id, { source, id, frame: auxData.frameId });
        }
        break;
      }
      case 'Runtime.executionContextDestroyed':
        t.contexts.delete((source.sessionId ?? '') + ':' + params.executionContextId);
        break;
      case 'Runtime.executionContextsCleared':
        for (const [id, ctx] of t.contexts) {
          if (ctx.source.sessionId === source.sessionId) t.contexts.delete(id);
        }
        break;
      case 'Fetch.requestPaused':
        void paused(t, params);
        break;
      case 'Page.frameNavigated':
        if (!params.frame.parentId && !source.sessionId) {
          t.frame = params.frame.id;
          t.revision++;
          t.console.length = t.network.length = 0;
          t.inflight.clear();
          t.activity.clear();
        }
        break;
      case 'Page.javascriptDialogOpening':
        t.dialog = { source, type: params.type,
          sensitive: /password|passcode|captcha|2fa|otp|one.time|verification code|parol[ăa]|cod de verificare/i.test(params.message) };
        break;
      case 'Page.javascriptDialogClosed':
        t.dialog = null;
        break;
      // Retain types and timing only. Never copy arguments, bodies, headers,
      // URL queries or user-entered data into diagnostics.
      case 'Runtime.consoleAPICalled':
        push(t.console, { level: params.type, time: Date.now() });
        break;
      case 'Runtime.exceptionThrown':
        push(t.console, { level: 'exception', time: Date.now() });
        break;
      case 'Network.requestWillBeSent': {
        const frame = params.frameId || t.frame;
        // A cross-site navigation can start in the parent and finish in the
        // new child debugger session. The request ID survives that transition.
        t.inflight.set(params.requestId, { frame, sessionId: source.sessionId });
        t.changed = Date.now();
        t.activity.set(frame, t.changed);
        break;
      }
      case 'Network.responseReceived':
        push(t.network, { type: params.type, status: params.response.status });
        break;
      case 'Network.loadingFinished':
      case 'Network.loadingFailed': {
        const frame = t.inflight.get(params.requestId)?.frame;
        t.inflight.delete(params.requestId);
        t.changed = Date.now();
        if (frame) t.activity.set(frame, t.changed);
        break;
      }
    }
  });
  return { attach, detach, run };
}
