import { Rejection, alive, check, checkFile, pause, safeKey, web } from './policy.js';
import { page } from './page.js';

async function runPage(t, ctx, frame, operation, action, args, approved = null) {
  await ctx.guard();
  check(ctx.ui.allowed(t.session, frame.url), 'site_blocked');
  const results = await chrome.scripting.executeScript({
    target: { tabId: t.id, documentIds: [frame.documentId] },
    func: page, args: [operation, action, args, frame.url, approved, t.scope],
  });
  alive(t.session);
  const answer = results?.[0]?.result;
  check(answer, 'page_changed_read_again');
  if (answer.warning) ctx.ui.notice(t.session, 'warning');
  check(!answer.error, answer.error);
  return answer;
}

async function frameFor(t, ctx, frameId) {
  const frame = await chrome.webNavigation.getFrame({ tabId: t.id, frameId });
  check(frame?.documentId && frame.documentLifecycle === 'active', 'stale_frame_read_page_again');
  await ctx.ui.allow(t.session, frame.url);
  await ctx.guard();
  return frame;
}

// Chrome exposes numeric frame IDs to scripting and different IDs to CDP.
// Resolve only the chosen document in this extension's own isolated world.
// A fixed comparison returns one boolean, even for sibling frames at the
// same URL. No page expression, selector or script is accepted from a tool.
async function networkFrame(t, ctx, frame, frameId) {
  if (!frameId) return t.frame;
  const marker = crypto.randomUUID();
  await ctx.guard();
  check(ctx.ui.allowed(t.session, frame.url), 'site_blocked');
  await chrome.scripting.executeScript({
    target: { tabId: t.id, documentIds: [frame.documentId] },
    func: value => { globalThis[Symbol.for('codevalanche.networkFrame')] = value; }, args: [marker],
  });
  const matches = await Promise.all([...t.contexts.values()].map(async context => {
    const response = await ctx.cdp.run(t, 'Runtime.callFunctionOn', {
      executionContextId: context.id, returnByValue: true, arguments: [{ value: marker }],
      functionDeclaration: "function(value){return globalThis[Symbol.for('codevalanche.networkFrame')]===value}",
    }, context.source).catch(() => null);
    return response?.result?.value === true ? context.frame : null;
  }));
  const mapped = matches.filter(Boolean);
  check(mapped.length === 1, 'stale_frame_read_page_again');
  return mapped[0];
}

async function wait(t, ctx, frame, args) {
  const rev = t.revision;
  const start = Date.now();
  const limit = Math.min(30000, args.timeoutMs ?? 10000);
  const frameId = args.frameId ?? 0;
  const monitored = args.condition === 'network_idle' && args.frameId !== undefined
    ? await networkFrame(t, ctx, frame, frameId) : null;
  do {
    alive(t.session);
    if (args.condition === 'navigation' || args.condition === 'network_idle') {
      const now = await chrome.webNavigation.getFrame({ tabId: t.id, frameId });
      if (now?.documentId && now.documentLifecycle === 'active') {
        const moved = now.documentId !== frame.documentId || now.url !== frame.url;
        if (args.condition === 'navigation' && moved) {
          await ctx.ui.allow(t.session, now.url);
          return { changed: true, matched: true };
        }
        if (args.condition === 'network_idle') {
          if (monitored) check(!moved, 'page_changed_read_again');
          const busy = monitored ? [...t.inflight.values()].some(request => request.frame === monitored) : t.inflight.size > 0;
          const changed = monitored ? t.activity.get(monitored) ?? start : t.changed;
          if (!busy && Date.now() - changed > 500) {
            check(ctx.ui.allowed(t.session, now.url), 'permission_changed');
            return { matched: true, changed: t.revision !== rev };
          }
        }
      }
    }
    if (args.condition === 'text' || args.condition === 'element') {
      const match = await runPage(t, ctx, frame, 'read', 'wait_for', args);
      if (match.matched) return match;
    }
    await pause(t.session, 100);
  } while (Date.now() - start < limit);
  throw new Rejection('wait_timeout');
}

// A synchronous dialog can suspend execution of an injected function until the
// next tool call. Surface the dialog rather than waiting on that same function.
async function untilDialog(t, action) {
  let finished = false;
  const task = action().finally(() => { finished = true; });
  const watch = async () => {
    while (!finished && !t.dialog) await pause(t.session, 50);
    return t.dialog ? { changed: true, dialog: t.dialog.type } : task;
  };
  return Promise.race([task, watch()]);
}

async function screenshot(t, ctx, args) {
  const { ui, cdp, indicator, guard } = ctx;
  const inspect = async () => {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: t.id });
    check(frames?.length && frames.length <= 64, 'screenshot_frames_unavailable');
    for (const frame of frames) {
      await ui.allow(t.session, frame.url);
      await runPage(t, ctx, frame, 'inspect', 'screenshot', {});
    }
    return JSON.stringify(frames.map(f => [f.documentId, f.url]));
  };
  await ui.confirm(t.session, t.origin, 'screenshot', JSON.stringify(args));
  const before = await inspect();
  const { cssContentSize, cssVisualViewport } = await cdp.run(t, 'Page.getLayoutMetrics');
  const clip = args.fullPage
    ? { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height }
    : { x: cssVisualViewport.pageX + (args.x ?? 0), y: cssVisualViewport.pageY + (args.y ?? 0),
      width: args.width ?? cssVisualViewport.clientWidth, height: args.height ?? cssVisualViewport.clientHeight };
  check(clip.width > 0 && clip.height > 0 && clip.width <= 100000 && clip.height <= 100000, 'invalid_capture_region');
  // Page.captureScreenshot accepts its clip in device-independent pixels.
  // The tool and cssVisualViewport use CSS pixels, including the scroll offset.
  // Browser zoom converts the two. Device pixel ratio is not browser zoom.
  const zoom = cssVisualViewport.zoom ?? 1;
  check(Number.isFinite(zoom) && zoom > 0, 'invalid_viewport_zoom');
  const scale = Math.min(1, 3200 / Math.max(clip.width, clip.height));
  const capture = {
    x: clip.x * zoom, y: clip.y * zoom, width: clip.width * zoom, height: clip.height * zoom,
    scale: scale / zoom,
  };
  await guard();
  await indicator(t, 'hide');
  try {
    await pause(t.session, 50);
    await guard();
    const { data } = await cdp.run(t, 'Page.captureScreenshot', {
      format: 'jpeg', quality: 68, clip: capture, captureBeyondViewport: true,
    });
    check(data.length <= 2097152, 'screenshot_too_large_choose_region');
    check(before === await inspect(), 'page_changed_read_again');
    await guard();
    return { screenshot: { mimeType: 'image/jpeg', dataBase64: data },
      cssViewport: cssVisualViewport, cssClip: clip };
  } finally {
    if (!t.session.signal.aborted) await indicator(t, 'show').catch(() => {});
  }
}

async function keyPress(t, ctx, key) {
  const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32, Home: 36, End: 35,
    ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, PageUp: 33, PageDown: 34 };
  for (const type of ['keyDown', 'keyUp']) {
    await ctx.guard();
    await ctx.cdp.run(t, 'Input.dispatchKeyEvent', {
      type, key: key === 'Space' ? ' ' : key, code: key, windowsVirtualKeyCode: codes[key],
      ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
    });
  }
}

export async function interact(t, action, args, ctx) {
  const { ui, cdp, guard } = ctx;
  const s = t.session;
  if (action === 'read_console') return { entries: t.console };
  if (action === 'read_network') return { entries: t.network };
  if (action === 'handle_dialog') {
    const dialog = t.dialog;
    check(dialog, 'no_dialog');
    check(typeof args.accept === 'boolean');
    if (args.accept && dialog.sensitive) {
      throw new Rejection('user_takeover_required');
    }
    await ui.confirm(s, t.origin, action, JSON.stringify({ type: dialog.type, accept: args.accept, text: args.text }));
    await guard();
    check(t.dialog === dialog, 'dialog_changed');
    await cdp.run(t, 'Page.handleJavaScriptDialog', {
      accept: args.accept, ...(args.text !== undefined ? { promptText: args.text } : {}),
    }, dialog.source);
    return { changed: true };
  }
  if (action === 'screenshot') return screenshot(t, ctx, args);
  const frame = await frameFor(t, ctx, args.frameId ?? 0);
  if (action === 'wait_for') return wait(t, ctx, frame, args);
  if (['read_page', 'get_text', 'find'].includes(action)) {
    const result = await runPage(t, ctx, frame, 'read', action, args);
    if (action === 'read_page') {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: t.id });
      result.frames = [];
      for (const child of frames ?? []) {
        if (child.parentFrameId !== (args.frameId ?? 0) || result.frames.length >= 100) continue;
        try {
          result.frames.push({ frameId: child.frameId, origin: web(child.url).origin });
        } catch { /* No controls for browser-internal frames. */ }
      }
    }
    await guard();
    return result;
  }
  if (action === 'scroll') return runPage(t, ctx, frame, 'act', action, args);
  check(['type', 'click', 'double_click', 'hover', 'press_key', 'select_option', 'drag',
    'fill_form', 'upload_file'].includes(action), 'unknown_action');
  if (action === 'press_key') safeKey(args.key);
  if (action === 'upload_file') checkFile(args);
  if (action === 'fill_form') check(Array.isArray(args.fields) && args.fields.length > 0 && args.fields.length <= 40);
  const prepared = await runPage(t, ctx, frame, 'prepare', action, args);
  const details = prepared.snapshot;
  for (const item of prepared.plan) {
    for (const url of [item.url, item.destination]) if (url) await ui.allow(s, url);
  }
  const preview = JSON.stringify(prepared.plan, (key, value) => key === 'ref' ? undefined : value, 2);
  await ui.confirm(s, web(frame.url).origin, action, preview);
  for (const item of prepared.plan) {
    for (const url of [item.url, item.destination]) if (url) check(ui.allowed(s, url), 'permission_changed');
  }
  return untilDialog(t, async () => {
    t.capture = { frameId: args.frameId ?? 0, url: prepared.plan[0]?.url };
    const result = await runPage(t, ctx, frame, 'act', action, args, details);
    if (action === 'press_key' && !result.targetedKey) await keyPress(t, ctx, args.key);
    if (action === 'hover' && result.pointer) {
      await guard();
      await cdp.run(t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...result.pointer });
      delete result.pointer;
    }
    return result;
  });
}
