import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { WebSocketServer } from 'ws';

const [scenario, portText, root, keyPath, certPath] = process.argv.slice(2);
let port = Number(portText);
const app = express();
app.disable('x-powered-by');
app.get('/favicon.ico', (_request, response) => response.status(204).end());
app.get('/second', (_request, response) => response.type('html').send('<!doctype html><html><body><main data-testid="matrix-route">Second route</main><a href="/">Home</a></body></html>'));
app.get('/cookie-state', (request, response) => response.json({ cookie: request.headers.cookie || null }));
app.get('/redirect', (_request, response) => response.redirect(302, `http://127.0.0.1:${port}/landing?from=absolute-redirect`));
app.get(['/', '/landing'], async (_request, response) => {
  if (scenario === 'cookies') response.cookie('astra120-session', 'fixture-value', { httpOnly: true, sameSite: 'lax' });
  const value = await fs.readFile(`${root}/value.txt`, 'utf8');
  const socketScript = scenario === 'express-websocket' ? `<script>
    window.matrixSocket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/events');
    window.matrixSocket.addEventListener('open', () => window.matrixSocket.send('ASTRA120_SOCKET_PING'));
    window.matrixSocket.addEventListener('message', event => document.querySelector('[data-testid="matrix-socket"]').textContent = event.data);
  </script>` : '';
  const body = `<!doctype html><html><head><meta charset="utf-8"><title>ASTRA-120 ${scenario}</title></head><body><main>
    <h1 data-testid="matrix-value">${value.trim()}</h1><button data-testid="matrix-inspect">Inspect this element</button>
    <a href="/second" data-testid="matrix-navigation">Second route</a>
    <button data-testid="matrix-error" onclick="setTimeout(() => { throw new Error('ASTRA120_EXPECTED_RUNTIME_ERROR') }, 0)">Throw expected error</button>
    <output data-testid="matrix-socket">connecting</output>${socketScript}</main></body></html>`;
  if (scenario === 'compressed-html') response.type('html').set('Content-Encoding', 'gzip').send(gzipSync(body));
  else response.type('html').send(body);
});
const server = scenario === 'https' ? https.createServer({ key: await fs.readFile(keyPath), cert: await fs.readFile(certPath) }, app) : http.createServer(app);
if (scenario === 'express-websocket') {
  const sockets = new WebSocketServer({ server, path: '/events' });
  sockets.on('connection', socket => socket.on('message', value => socket.send(`echo:${value}`)));
}
server.on('error', error => {
  if (scenario === 'changed-port' && error.code === 'EADDRINUSE') { port += 1; server.listen(port, '127.0.0.1'); }
  else { console.error(error); process.exit(1); }
});
if (scenario === 'slow-start') await new Promise(resolve => setTimeout(resolve, 2200));
server.listen(port, '127.0.0.1', () => console.log(`ASTRA120_READY ${JSON.stringify({ port, protocol: scenario === 'https' ? 'https:' : 'http:' })}`));
