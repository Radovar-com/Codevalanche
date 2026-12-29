import assert from 'node:assert/strict'
import test from 'node:test'
import { request } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, statfs, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startWebRemoteServer } from '../web-remote/devServer.mjs'

const worktree = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
async function fixture(t) {
  const disk = await statfs(worktree)
  assert.ok(disk.bavail * disk.bsize >= 15 * 1024 ** 3, '15 GiB free required before fixture creation')
  const parent = path.join(worktree, '.dev-profile')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(path.join(parent, 'web-remote-server-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'assets'))
  await writeFile(path.join(root, 'index.html'), '<!doctype html><meta name="web-remote-style-nonce" content="__WEB_REMOTE_STYLE_NONCE__"><div id="root"></div><script defer src="/assets/app.123.js"></script>')
  await writeFile(path.join(root, 'assets/app.123.js'), 'document.title="fixture"')
  await writeFile(path.join(root, 'config.json'), '{"token":"this-file-must-never-be-served"}')
  await writeFile(path.join(root, '.env'), 'fixture-only-private-value')
  const server = await startWebRemoteServer({ root, port: 0 })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return { root, server, port: server.address().port }
}
async function get(port, pathname = '/', options = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers: { Host: `127.0.0.1:${port}`, ...options.headers } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject); req.end()
  })
}

test('real HTTP responses send strict CSP and no-store HTML/config without private disk config', async t => {
  const { port } = await fixture(t)
  for (const pathname of ['/', '/index.html', '/oauth/callback?code=fixture', '/config.json', '/web-remote-config.json']) {
    const response = await get(port, pathname)
    assert.equal(response.status, 200)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['referrer-policy'], 'no-referrer')
    assert.match(response.headers['content-security-policy'], /default-src 'none'/)
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.doesNotMatch(response.headers['content-security-policy'], /unsafe-inline|unsafe-eval/)
    assert.doesNotMatch(response.body, /this-file-must-never-be-served|fixture-only-private-value/)
    if (pathname.endsWith('config.json')) assert.equal(JSON.parse(response.body).setupRequired, true)
  }
})

test('only the actual EXE welcome icon path is served from the staged app-icons directory', async t => {
  const {root,port}=await fixture(t)
  const svg=await readFile(new URL('../public/app-icons/codevalanche-app-icon-default.svg',import.meta.url),'utf8')
  await mkdir(path.join(root,'app-icons'))
  await writeFile(path.join(root,'app-icons/codevalanche-app-icon-default.svg'),svg)
  await writeFile(path.join(root,'app-icons/private.svg'),'<svg>not allowed</svg>')
  const response=await get(port,'/app-icons/codevalanche-app-icon-default.svg')
  assert.equal(response.status,200)
  assert.equal(response.headers['content-type'],'image/svg+xml')
  assert.equal(response.body,svg)
  assert.equal((await get(port,'/app-icons/private.svg')).status,404)
})

test('each HTML response binds a fresh unpredictable nonce only to trusted native component styles', async t => {
  const { port } = await fixture(t)
  const seen = new Set()
  for (const pathname of ['/', '/index.html', '/oauth/callback', '/']) {
    const response = await get(port, pathname)
    const nonce = response.body.match(/name="web-remote-style-nonce" content="([A-Za-z0-9+/]{43}=)"/)?.[1]
    assert.ok(nonce)
    assert.equal(Buffer.from(nonce, 'base64').length, 32)
    assert.ok(!seen.has(nonce)); seen.add(nonce)
    assert.ok(response.headers['content-security-policy'].includes(`style-src 'self' 'nonce-${nonce}';`))
    assert.match(response.headers['content-security-policy'], /script-src 'self'; script-src-attr 'none';/)
    assert.doesNotMatch(response.body, /__WEB_REMOTE_STYLE_NONCE__|<style|<script(?! defer src=)/i)
  }
  assert.doesNotMatch((await get(port, '/assets/app.123.js')).headers['content-security-policy'], /nonce-/)
})

test('asset MIME and HEAD responses are correct and never expose arbitrary files', async t => {
  const { port } = await fixture(t)
  const asset = await get(port, '/assets/app.123.js')
  assert.equal(asset.status, 200)
  assert.match(asset.headers['content-type'], /^text\/javascript/)
  assert.equal(asset.body, 'document.title="fixture"')
  const head = await get(port, '/', { method: 'HEAD' })
  assert.equal(head.status, 200); assert.equal(head.body, '')
  for (const pathname of ['/.env', '/assets/', '/assets', '/account.mjs', '/package.json', '/DEPLOY-PLAN.md', '/oauth/callback/extra', '/unknown']) {
    assert.equal((await get(port, pathname)).status, 404, pathname)
  }
})

test('traversal, absolute targets and encoded separators cannot escape the static root', async t => {
  const { port } = await fixture(t)
  for (const pathname of ['/../package.json', '/%2e%2e/package.json', '/assets/..%2f.env', '/assets%5c..%5c.env', '//evil.example/', 'http://evil.example/']) {
    const response = await get(port, pathname)
    assert.ok([400, 404].includes(response.status), pathname)
    assert.doesNotMatch(response.body, /fixture-only-private-value/)
  }
})

test('DNS rebinding and unsafe methods are refused before reading assets', async t => {
  const { port } = await fixture(t)
  for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.evil.example`]) {
    assert.equal((await get(port, '/', { headers: { Host: host } })).status, 403)
  }
  assert.equal((await get(port, '/', { headers: { Origin: 'https://evil.example' } })).status, 403)
  const post = await get(port, '/', { method: 'POST' })
  assert.equal(post.status, 405); assert.equal(post.headers.allow, 'GET, HEAD')
})

test('the server cannot bind a public interface or follow a junction root', async t => {
  const { root } = await fixture(t)
  const refuses = (options, pattern) => assert.rejects(async () => {
    const unexpected = await startWebRemoteServer(options)
    unexpected.closeAllConnections()
    await new Promise(resolve => unexpected.close(resolve))
  }, pattern)
  await refuses({ root, host: '0.0.0.0', port: 0 }, /web_remote_loopback_required/)
  await refuses({ root, port: 3000 }, /web_remote_port_invalid/)
  await refuses({ root, port: 3435 }, /web_remote_port_invalid/)
  await refuses({ root: worktree, port: 0 }, /web_remote_root_invalid/)
  const alias = root + '-junction'
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(() => rm(alias, { force: true, recursive: false }))
  await refuses({ root: alias, port: 0 }, /web_remote_root_invalid/)
})

test('a junction swapped into the assets directory cannot expose another directory', async t => {
  const { root, port } = await fixture(t)
  const privateDir = path.join(root, 'private')
  await mkdir(privateDir)
  await writeFile(path.join(privateDir, 'app.123.js'), 'fixture-private-script')
  await rm(path.join(root, 'assets'), { recursive: true })
  await symlink(privateDir, path.join(root, 'assets'), process.platform === 'win32' ? 'junction' : 'dir')
  const response = await get(port, '/assets/app.123.js')
  assert.equal(response.status, 404)
  assert.doesNotMatch(response.body, /fixture-private-script/)
})

async function buildFixture(t) {
  const disk = await statfs(worktree)
  assert.ok(disk.bavail * disk.bsize >= 15 * 1024 ** 3)
  const parent = path.join(worktree, '.dev-profile')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(path.join(parent, 'web-remote-build-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entry = path.join(root, 'fixture.tsx')
  await writeFile(entry, 'const title: string = "standalone fixture"; document.title = title;')
  return { root, entry, output: path.join(root, 'dist') }
}

test('standalone build emits only external assets and empty public config by default', async t => {
  const { buildWebRemote } = await import('../web-remote/build.mjs')
  const { entry, output } = await buildFixture(t)
  const result = await buildWebRemote({ entry, output })
  const html = await readFile(path.join(output, 'index.html'), 'utf8')
  assert.match(html, /<script defer src="\/assets\/web-remote\.[a-f0-9]+\.js"><\/script>/)
  assert.match(html, /<link rel="stylesheet" href="\/assets\/[^"]+\.css">/)
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=|<script(?! defer src=)/i)
  assert.equal(JSON.parse(await readFile(path.join(output, 'config.json'), 'utf8')).setupRequired, true)
  assert.ok(result.files.some(file => file.endsWith('.css')))
  assert.match(await readFile(path.join(output, '_headers'), 'utf8'), /Content-Security-Policy: default-src 'none'/)
})

test('build refuses native imports and outputs outside its own worktree', async t => {
  const { buildWebRemote } = await import('../web-remote/build.mjs')
  const { entry, output } = await buildFixture(t)
  await assert.rejects(buildWebRemote({ entry, output: path.dirname(worktree) }), /web_remote_output_invalid/)
  await writeFile(entry, 'import fs from "node:fs"; document.title = String(fs);')
  await assert.rejects(buildWebRemote({ entry, output }), /browser_native_import_refused/)
})
