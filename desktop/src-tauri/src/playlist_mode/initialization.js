;(() => {
  Object.defineProperty(window, '__CODEVALANCHE_PLAYLIST__', { value: true });
  const privateText = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const protect = element => {
    if (!(element instanceof Element)) return;
    element.style?.setProperty('animation', 'none', 'important');
    element.style?.setProperty('transition', 'none', 'important');
    if (element.matches('input[type=password],input[type=email]') || [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && privateText.test(node.textContent || ''))) {
      element.setAttribute('data-playlist-private', 'true');
      element.style?.setProperty('filter', 'blur(8px)', 'important');
      if (!element.matches('input')) element.style?.setProperty('visibility', 'hidden', 'important');
    }
    if (element.matches('[data-testid="codevalanche-sidebar-account-name"]')) element.style?.setProperty('visibility', 'hidden', 'important');
  };
  const walk = root => {
    if (root instanceof Element) { protect(root); root.querySelectorAll('*').forEach(protect); }
    else if (root.nodeType === Node.TEXT_NODE) protect(root.parentElement);
  };
  const ready = () => {
    // This script exists only in playlist mode. Keep the first navigation
    // receipt independent of React, account restoration and the ready latch.
    try {
      const navigation = performance.getEntriesByType('navigation')[0];
      const receipt = { stage: 'document.ready', kind: window.__CODEVALANCHE_BOOTSTRAP_DOCUMENT__ === true ? 'bootstrap' : location.pathname === '/studio' ? 'studio' : 'other',
        timeOriginMs: performance.timeOrigin, atMs: performance.now(), visible: document.visibilityState === 'visible', focused: document.hasFocus() };
      const fields = { requestStartMs: 'requestStart', responseStartMs: 'responseStart', responseEndMs: 'responseEnd', domInteractiveMs: 'domInteractive', domContentLoadedMs: 'domContentLoadedEventStart', loadEndMs: 'loadEventEnd' };
      for (const [key, source] of Object.entries(fields)) {
        const value = navigation?.[source];
        if (Number.isFinite(value) && value >= 0 && value <= 86400000) receipt[key] = value;
      }
      window.__TAURI_INTERNALS__?.invoke('playlist_action', { action: 'boot.navigation', screen: 'native', diagnostic: receipt }).catch(() => {});
    } catch { /* A receipt cannot delay or refuse the document. */ }
    document.documentElement.dataset.playlistTest = 'true';
    walk(document.documentElement);
    new MutationObserver(records => records.forEach(record => {
      if (record.type === 'characterData') walk(record.target);
      record.addedNodes.forEach(walk);
    })).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true }); else ready();
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target.closest('[data-testid]') : null;
    if (target) window.__TAURI_INTERNALS__?.invoke('playlist_action', { action: target.getAttribute('data-testid'), screen: location.pathname }).catch(() => {});
  }, true);
})();
