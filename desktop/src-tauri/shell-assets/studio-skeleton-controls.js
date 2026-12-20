// Native initialization only; the bundled first-paint document stays scriptless.
// The leading semicolon keeps this script its own statement whatever is injected before it.
;(() => {
  const url = new URL(window.location.href);
  const localOrigin = (url.protocol === "http:" && url.hostname === "tauri.localhost")
    || (url.protocol === "tauri:" && url.hostname === "localhost");
  if (!localOrigin || url.pathname !== "/studio-skeleton.html" || url.port
    || url.search || url.hash || url.username || url.password) return;

  const drawsControls = __RENDERER_DRAWS_CONTROLS__;
  const markNativeControls = () => {
    if (!document.documentElement) return false;
    document.documentElement.setAttribute("data-skeleton-native-controls", String(!drawsControls));
    return true;
  };
  if (!markNativeControls()) {
    const observer = new MutationObserver(() => {
      if (markNativeControls()) observer.disconnect();
    });
    observer.observe(document, { childList: true });
  }
  if (!drawsControls) return;

  const commands = new Set(["window_minimize", "window_toggle_maximize", "window_close"]);
  document.addEventListener("click", event => {
    const button = event.target instanceof Element
      ? event.target.closest(".skeleton-caption-button[data-window-command]") : null;
    if (!button || !button.closest('[data-testid="codevalanche-skeleton-titlebar"]')) return;
    const command = button.getAttribute("data-window-command");
    if (!commands.has(command)) return;
    event.preventDefault();
    event.stopPropagation();
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke === "function") Promise.resolve(invoke(command)).catch(() => {});
  }, true);
})();
