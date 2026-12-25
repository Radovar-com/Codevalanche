(() => {
  Object.defineProperty(window, "codevalancheDefaultTheme", { value: "onyx" });
  // The native boot frame (studio-skeleton.html) paints its bar with --tabs-bg;
  // Studio sets its own on the bar itself. The root element may not exist yet.
  const light = window.matchMedia("(prefers-color-scheme: light)");
  const paint = () => {
    const root = document.documentElement;
    if (!root) return false;
    if (light.matches) root.style.setProperty("--tabs-bg", "#d4d5d6");
    return true;
  };
  if (!paint()) new MutationObserver((_, observer) => { if (paint()) observer.disconnect(); }).observe(document, { childList: true });
})();
