// Disposable TLS origin for the native Rust update conformance tests.
// All keys, feeds, and installer-shaped bytes live under the calling test root.
import fs from 'node:fs'
import https from 'node:https'
const [key, cert, feedPath, payloadPath] = process.argv.slice(2)
const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
  const port = server.address().port
  if (request.url === '/redirect') {
    response.writeHead(302, { location: `https://localhost:${port}/headers` }); response.end(); return
  }
  if (request.url === '/loop') {
    response.writeHead(302, { location: '/loop' }); response.end(); return
  }
  if (request.url === '/private') {
    response.writeHead(302, { location: 'https://10.0.0.1/private' }); response.end(); return
  }
  if (request.url === '/headers') {
    response.end(JSON.stringify({ authorization: request.headers.authorization ?? null })); return
  }
  if (request.url?.startsWith('/feed')) {
    const feed = fs.readFileSync(feedPath)
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': feed.length }); response.end(feed); return
  }
  if (request.url === '/artifact') {
    const payload = fs.readFileSync(payloadPath)
    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? '')
    const offset = range ? Number(range[1]) : 0
    const status = offset > 0 ? 206 : 200
    const headers = { 'content-length': payload.length - offset }
    if (offset > 0) headers['content-range'] = `bytes ${offset}-${payload.length - 1}/${payload.length}`
    response.writeHead(status, headers); response.end(payload.subarray(offset)); return
  }
  response.writeHead(404); response.end()
})
server.listen(0, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`))
