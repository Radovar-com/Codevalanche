if (window !== window.top) window.addEventListener("wheel", function (event) {
  if (event.isTrusted && event.ctrlKey && !event.defaultPrevented) window.top.postMessage({ type: "cv-frame-wheel-zoom", delta: event.wheelDeltaY }, "*");
}, { passive: true });
