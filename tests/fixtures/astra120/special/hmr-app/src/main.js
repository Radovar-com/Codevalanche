import { value } from "./value.js";

const heading = document.querySelector('[data-testid="matrix-value"]');
const render = nextValue => { heading.textContent = nextValue; };
render(value);

document.querySelector('[data-testid="matrix-error"]').addEventListener("click", () => {
  setTimeout(() => { throw new Error("ASTRA120_EXPECTED_RUNTIME_ERROR"); }, 0);
});
window.__astra120AppBootstrap = { ready: true, errorHandlerInstalled: true };

if (document.body.dataset.matrixScenario === "express-websocket") {
  const socket = new WebSocket(location.origin.replace(/^http/, "ws") + "/events");
  window.matrixSocket = socket;
  socket.addEventListener("open", () => socket.send("ASTRA120_SOCKET_PING"));
  socket.addEventListener("message", event => {
    document.querySelector('[data-testid="matrix-socket"]').textContent = event.data;
  });
}

if (import.meta.hot) {
  import.meta.hot.accept("./value.js", updated => {
    if (updated) render(updated.value);
  });
}
