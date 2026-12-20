;(() => {
  const diagnostic = window.__CODEVALANCHE_PLAYLIST__ === true;
  if (diagnostic) window.__CODEVALANCHE_BOOTSTRAP_DOCUMENT__ = true;
  let frameCount = 0;
  let waitingTimer;
  let handoffTimer;
  let frameHandle;
  let committed = document.readyState !== 'loading';
  let navigated = false;
  const report = stage => {
    if (!diagnostic) return;
    try {
      const receipt = { stage, kind: 'bootstrap', timeOriginMs: performance.timeOrigin,
        atMs: performance.now(), frameCount, visible: document.visibilityState === 'visible', focused: document.hasFocus() };
      window.__TAURI_INTERNALS__?.invoke('playlist_action', { action: 'boot.navigation', screen: 'native', diagnostic: receipt }).catch(() => {});
    } catch { /* Diagnostics never own navigation. */ }
  };
  const navigate = () => {
    if (!committed || navigated) return;
    navigated = true;
    clearTimeout(handoffTimer);
    cancelAnimationFrame(frameHandle);
    if (diagnostic) clearTimeout(waitingTimer);
    report('bootstrap.navigate');
    location.replace('/studio');
  };
  const afterCommit = () => {
    committed = true;
    if (navigated) return;
    if (frameCount === 2) { navigate(); return; }
    // The 200 response has committed its own same-site document before this
    // event. Keep the two-frame visual fast path, but do not let a compositor
    // that withholds callbacks prevent the authenticated document navigation.
    handoffTimer = setTimeout(() => { report('bootstrap.waiting'); navigate(); }, 250);
  };
  report('bootstrap.script');
  if (diagnostic) waitingTimer = setTimeout(() => report('bootstrap.waiting'), 1000);
  if (committed) afterCommit();
  else document.addEventListener('DOMContentLoaded', afterCommit, { once: true });
  frameHandle = requestAnimationFrame(() => {
    if (navigated) return;
    frameCount = 1;
    report('bootstrap.frame1');
    frameHandle = requestAnimationFrame(() => {
      if (navigated) return;
      frameCount = 2;
      report('bootstrap.frame2');
      navigate();
    });
  });
})();
