import { createServer } from 'node:http'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readWebRemotePublicConfig, webRemoteHeaders } from './publicConfig.mjs'
import { renderWebRemoteHtml } from './renderHtml.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8' }
function requestPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.length > 8192 || /[\\\p{Cc} ]/u.test(raw)) return null
  const encoded = raw.split('?')[0]
  if (/%(?:2f|5c|00)/i.test(encoded)) return null
  let decoded
  try { decoded = decodeURIComponent(encoded) } catch { return null }
  if (/[\\\p{Cc} ]/u.test(decoded) || decoded.split('/').some(part => part === '.' || part === '..')) return null
  return decoded
}
function staticFile(pathname) {
  if (['/', '/index.html', '/oauth/callback'].includes(pathname)) return 'index.html'
  if (pathname === '/app-icons/codevalanche-app-icon-default.svg') return pathname.slice(1)
  if (/^\/assets\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css|svg|png|woff2)$/.test(pathname)
    || /^\/codevalanche-[a-z0-9-]+\.(?:svg|png)$/.test(pathname)) return pathname.slice(1)
  return null
}
export async function startWebRemoteServer({ root = path.resolve(here, '../.dev-profile/web-remote-dist'), config = null, host = '127.0.0.1', port = 3434 } = {}) {
  if (host !== '127.0.0.1') throw Error('web_remote_loopback_required')
  if (![0, 3434].includes(port)) throw Error('web_remote_port_invalid')
  root = path.resolve(root)
  if (!root.startsWith(path.resolve(here, '../.dev-profile') + path.sep)) throw Error('web_remote_root_invalid')
  try { if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory()) throw Error() } catch { throw Error('web_remote_root_invalid') }
  const publicConfig = readWebRemotePublicConfig(config), headers = webRemoteHeaders(publicConfig)
  const server = createServer(async (req, res) => {
    const finish = (status, body = '', contentType = 'text/plain; charset=utf-8', extra = {}) => {
      res.writeHead(status, { ...headers, 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body), ...extra })
      res.end(req.method === 'HEAD' ? undefined : body)
    }
    try {
      const actualPort = server.address()?.port
      const hosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]
      const hostCount = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length
      if (hostCount !== 1 || !hosts.includes(req.headers.host) || req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return finish(403, 'Forbidden')
      if (!['GET', 'HEAD'].includes(req.method)) return finish(405, 'Method not allowed', undefined, { Allow: 'GET, HEAD' })
      const pathname = requestPath(req.url)
      if (pathname === null) return finish(400, 'Bad request')
      if (['/config.json', '/web-remote-config.json'].includes(pathname)) return finish(200, JSON.stringify(publicConfig), 'application/json; charset=utf-8')
      const relative = staticFile(pathname)
      if (!relative) return finish(404, 'Not found')
      const filename = path.join(root, relative)
      let bytes
      try {
        const stats = await lstat(filename)
        if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 32 * 1024 ** 2 || (await realpath(filename)) !== filename) return finish(404, 'Not found')
        bytes = await readFile(filename)
      } catch { return finish(404, 'Not found') }
      if (relative === 'index.html') {
        const document = renderWebRemoteHtml(bytes.toString('utf8'), publicConfig)
        return finish(200, document.body, types['.html'], document.headers)
      }
      return finish(200, bytes, types[path.extname(filename)])
    } catch { if (!res.headersSent) finish(500, 'Unavailable'); else res.destroy() }
  })
  server.requestTimeout = 5000; server.headersTimeout = 5000; server.maxHeadersCount = 64
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  return server
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.some((value, index) => index % 2 === 0 && !['--root', '--dist', '--config'].includes(value)) || args.length % 2) throw Error('web_remote_arguments_invalid')
    const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1] }
    const root = path.resolve(option('--root') ?? option('--dist') ?? path.resolve(here, '../.dev-profile/web-remote-dist'))
    const configPath = option('--config') ?? path.join(root, 'config.json')
    const bytes = await readFile(configPath)
    if (bytes.byteLength > 8192) throw Error('web_remote_public_config_invalid')
    const server = await startWebRemoteServer({ root, config: JSON.parse(bytes.toString('utf8')) })
    process.stdout.write('Web remote: http://127.0.0.1:3434\n')
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.closeAllConnections(); server.close() })
  } catch { process.stderr.write('Web remote server could not start. Check the build, public configuration and loopback port.\n'); process.exitCode = 1 }
}
