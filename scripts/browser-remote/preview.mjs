import { createServer } from 'node:http';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBrowserRemoteConfig, browserRemoteHeaders } from '../../lib/browser-remote/browserRemoteConfig.mjs';
import { browserRemoteCompanionPaths } from './public-assets.mjs';

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
export async function startBrowserPreview({ directory, port = 43815, config }) {
  const root = await realpath(directory);
  if (config === undefined) {
    let text;
    try { text = await readFile(path.join(root, 'browser-remote-config.json'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (text !== undefined) {
      if (text.length > 8192) throw new Error('public_config_too_large');
      try { config = JSON.parse(text); } catch { throw new Error('public_config_invalid_json'); }
    }
  }
  const publicConfig = readBrowserRemoteConfig(config, { allowLoopback: true });
  const server = createServer(async (req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent((req.url ?? '/').split('?')[0]);
      if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(piece => piece === '..' || piece === '.')) throw new Error('path');
    } catch { res.writeHead(400); res.end(); return; }
    const headers = browserRemoteHeaders(publicConfig, pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...headers, Allow: 'GET, HEAD' }); res.end(); return; }
    if (pathname === '/browser-remote-config.json') {
      const { version, relayBaseUrl, allowedViewerOrigins } = publicConfig;
      res.writeHead(200, { ...headers, 'Content-Type': mime['.json'] });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ version, relayBaseUrl, allowedViewerOrigins }));
      return;
    }
    const html = pathname === '/' || pathname === '/studio' || pathname.startsWith('/studio/') || pathname === '/browser-remote' || pathname.startsWith('/browser-remote/');
    const allowed = html || pathname.startsWith('/assets/') || /^\/codevalanche-[a-z0-9-]+\.(svg|png)$/.test(pathname) || browserRemoteCompanionPaths.includes(pathname) || pathname === '/codevalanche-voice-capture-worklet.js' || pathname === '/THIRD-PARTY-NOTICES.txt';
    if (!allowed) { res.writeHead(404, headers); res.end(); return; }
    try {
      const requested = await realpath(path.join(root, html ? 'index.html' : pathname.slice(1)));
      if (!requested.startsWith(root + path.sep) || !(await stat(requested)).isFile()) { res.writeHead(404, headers); res.end(); return; }
      const bytes = await readFile(requested);
      res.writeHead(200, { ...headers, 'Content-Type': mime[path.extname(requested)] ?? 'application/octet-stream', 'Content-Length': bytes.length });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500, headers); res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const address = server.address();
  let closing;
  return { url: `http://127.0.0.1:${address.port}`, pid: process.pid, close() { return closing ??= new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
  const directory = option('--directory');
  if (!directory) throw new Error('--directory is required');
  const configPath = option('--config');
  const config = configPath ? JSON.parse(await readFile(configPath, 'utf8')) : undefined;
  const preview = await startBrowserPreview({ directory, port: Number(option('--port', '43815')), config });
  const handle = option('--handle');
  if (handle) await writeFile(handle, JSON.stringify({ pid: process.pid, url: preview.url, directory: path.resolve(directory), startedUtc: new Date().toISOString() }, null, 2));
  process.stdout.write(JSON.stringify({ pid: preview.pid, url: preview.url }) + '\n');
  const shutdown = () => { preview.close().then(() => { process.exitCode = 0; }); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
}
