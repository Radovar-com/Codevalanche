// Servește exportul static al interfeței (studio-static/out) pe un port local,
// pentru capturile Vitrinei. Nu pornește Next și nu atinge portul 3000.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon' }

export function serveStatic(root, port) {
  const base = fs.realpathSync.native(root)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const candidates = [rel, rel + '.html', path.join(rel, 'index.html')]
    for (const candidate of candidates) {
      const file = path.resolve(base, candidate)
      if (!file.startsWith(base + path.sep) && file !== base) break
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' })
        fs.createReadStream(file).pipe(res)
        return
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false}')
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}

if (process.argv[2]) {
  await serveStatic(process.argv[2], Number(process.argv[3] ?? 4815))
  console.log('ready')
}
