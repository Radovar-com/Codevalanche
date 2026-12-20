import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { gzipSync } from "node:zlib";
import express from "express";
import { createServer as createViteServer } from "vite";
import { WebSocketServer } from "ws";

const [scenario, portText, root, keyPath, certPath] = process.argv.slice(2);
let port = Number(portText);
const protocol = scenario === "https" ? "https:" : "http:";
const app = express();
app.disable("x-powered-by");
const credentials = scenario === "https" ? { key: await fs.readFile(keyPath), cert: await fs.readFile(certPath) } : undefined;
const server = credentials ? https.createServer(credentials, app) : http.createServer(app);

if (scenario === "express-websocket") {
  const applicationSockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (new URL(request.url, "http://127.0.0.1").pathname !== "/events") return;
    applicationSockets.handleUpgrade(request, socket, head, connected => {
      applicationSockets.emit("connection", connected, request);
    });
  });
  applicationSockets.on("connection", socket => socket.on("message", message => socket.send(`echo:${message}`)));
}

if (scenario === "slow-start") await new Promise(resolve => setTimeout(resolve, 2200));
for (;;) {
  try {
    await new Promise((resolve, reject) => {
      const failed = error => { server.off("listening", ready); reject(error); };
      const ready = () => { server.off("error", failed); resolve(); };
      server.once("error", failed);
      server.once("listening", ready);
      server.listen(port, "127.0.0.1");
    });
    break;
  } catch (error) {
    if (scenario !== "changed-port" || error.code !== "EADDRINUSE") throw error;
    port += 1;
  }
}

// Vite owns its real module graph, watcher and HMR protocol. The application
// WebSocket above handles only /events, leaving vite-hmr upgrades untouched.
const vite = await createViteServer({
  root,
  appType: "custom",
  server: {
    middlewareMode: true, host: "127.0.0.1", port, https: credentials, hmr: { server },
    // Observe completed saves independently: the pinned Vite watcher drops
    // repeated change notifications inside its 50 ms throttle window.
    watch: { awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 10 } },
  },
});
app.get("/favicon.ico", (_request, response) => response.status(204).end());
app.get("/cookie-state", (request, response) => response.json({ cookie: request.headers.cookie || null }));
app.get("/redirect", (_request, response) => response.redirect(302, `${protocol}//127.0.0.1:${port}/landing?from=absolute-redirect`));
app.use(vite.middlewares);
app.get(["/", "/landing", "/second"], async (request, response, next) => {
  try {
    if (scenario === "cookies") response.cookie("astra120-session", "fixture-value", { httpOnly: true, sameSite: "lax" });
    const filename = request.path === "/second" ? "second.html" : "index.html";
    const template = (await fs.readFile(path.join(root, filename), "utf8")).replaceAll("__ASTRA120_SCENARIO__", scenario);
    const html = await vite.transformIndexHtml(request.originalUrl, template);
    if (scenario === "compressed-html") response.type("html").set("Content-Encoding", "gzip").send(gzipSync(html));
    else response.type("html").send(html);
  } catch (error) { vite.ssrFixStacktrace(error); next(error); }
});

console.log(`ASTRA120_READY ${JSON.stringify({ port, protocol })}`);
