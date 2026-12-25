import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'

import { gradeObservation, prepareRustSatellite, startSatelliteProcess } from '../helpers/rustSatelliteHarness.mts'

const satellite = 'desktop-host-domain'
const executable = (await prepareRustSatellite(satellite))['codevalanche-terminal']
async function fixture(t) {
  await mkdir('test-results/fn7', { recursive: true })
  const profile = await mkdtemp(path.resolve('test-results/fn7/terminal-șpațiu '))
  await mkdir(path.join(profile, 'auth'))
  const calls = []
  let failStatus = 0
  let responder
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk
    const call = { path: req.url, method: req.method, token: req.headers['x-codevalanche-desktop-launch-token'], body: text ? JSON.parse(text) : null }
    calls.push(call)
    if (responder) return responder(req, res)
    if (failStatus) { res.writeHead(failStatus, { Location: 'https://example.invalid/' }); return res.end('{"ok":false,"error":"private-secret"}') }
    const route = call.path.replace('/__codevalanche/terminal/api', '/api')
    const body = route === '/api/codevalanche/workspaces' ? { ok: true, workspaces: [{ id: 'workspace', rootDir: profile }] } :
      route.endsWith('/agent/running') ? { ok: true, runs: [] } :
      route.endsWith('/conversations') && call.method === 'GET' ? { ok: true, conversations: [{ id: 'conversation', title: 'Salut\u001b[31m', updatedAt: '2026-10-26' }] } :
      route.endsWith('/conversations') ? { ok: true, conversation: { id: 'conversation' } } :
      route.includes('/conversations/') ? { ok: true, conversation: { id: 'conversation' } } : { ok: true }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const descriptor = { origin, proxyOrigin: origin, token: 'a'.repeat(64) }
  await writeFile(path.join(profile, 'auth/terminal-session.json'), JSON.stringify(descriptor))
  await writeFile(path.join(profile, 'settings.json'), '{"localization":{"uiLocale":"ro"}}')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(profile, { recursive: true, force: true }) })
  const run = args => new Promise(resolve => {
    const child = spawn(executable, ['--profile', profile, ...args], { cwd: profile, windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', bytes => out += bytes); child.stderr.on('data', bytes => err += bytes)
    child.on('error', error => resolve({ code: -1, out, err: error.code }))
    child.on('close', code => resolve({ code, out, err }))
  })
  return { profile, calls, run, descriptor, setFailure: status => { failStatus = status }, setResponse: callback => { responder = callback } }
}

test('Rust terminal status calls the native door with the token and translated output', async t => {
  const f = await fixture(t)
  const process = startSatelliteProcess(executable, ['--profile', f.profile, 'status'], { cwd: f.profile })
  const line = await process.observeStdoutTextLine('terminal status', 10_000)
  const code = await process.waitForExit('terminal status', 10_000)
  const result = { code, out: process.stdoutText(), err: process.log() }
  assert.deepEqual(gradeObservation(satellite, 'status', line, 'translated status'), { locale: 'ro', active: 0 })
  assert.equal(result.code, 0, result.err); assert.match(result.out, /Codevalanche este pornit/)
  assert.equal(f.calls[0].path, '/__codevalanche/terminal/api/codevalanche-desktop/agent/running')
  assert.equal(f.calls[0].token, 'a'.repeat(64)); assert.ok(!result.out.includes('aaaa'))
})
test('Rust list persists the same private numbering and rechecks before open', async t => {
  const f = await fixture(t); let result = await f.run(['list'])
  assert.equal(result.code, 0, result.err); assert.match(result.out, /1\./); assert.ok(!result.out.includes('\u001b'))
  const saved = JSON.parse(await readFile(path.join(f.profile, 'terminal-list.json'), 'utf8'))
  assert.equal(saved.origin, f.descriptor.origin); assert.equal(saved.rows[0].conversationId, 'conversation'); assert.ok(!JSON.stringify(saved).includes('a'.repeat(64)))
  result = await f.run(['open', '1']); assert.equal(result.code, 0, result.err)
  assert.deepEqual(f.calls.at(-1).body, { workspaceId: 'workspace', conversationId: 'conversation' })
  await writeFile(path.join(f.profile, 'auth/terminal-session.json'), JSON.stringify({ ...f.descriptor, token: 'b'.repeat(64) }))
  const count = f.calls.length; assert.notEqual((await f.run(['open', '1'])).code, 0); assert.equal(f.calls.length, count)
})
test('Rust terminal new preserves Unicode text and actual cwd', async t => {
  const f = await fixture(t); const result = await f.run(['new', 'Fă o pagină în română 🌨️'])
  assert.equal(result.code, 0, result.err); assert.equal(f.calls.at(-1).body.text, 'Fă o pagină în română 🌨️')
  assert.equal(f.calls.at(-1).body.workspaceId, 'workspace')
})
test('Rust terminal refuses invalid arguments and non-loopback descriptors before effects', async t => {
  const f = await fixture(t)
  for (const args of [[], ['list', 'extra'], ['open', '0'], ['new', ' ']]) assert.notEqual((await f.run(args)).code, 0)
  await writeFile(path.join(f.profile, 'auth/terminal-session.json'), JSON.stringify({ ...f.descriptor, proxyOrigin: 'https://example.invalid/' }))
  assert.notEqual((await f.run(['status'])).code, 0); assert.equal(f.calls.length, 0)
})
test('Rust terminal never follows redirects or prints raw server errors', async t => {
  const f = await fixture(t)
  for (const status of [302, 401, 403, 500]) {
    f.setFailure(status); const result = await f.run(['status']); assert.notEqual(result.code, 0)
    assert.ok(!result.err.includes('private-secret')); assert.ok(!result.err.includes('aaaa'))
  }
  assert.equal(f.calls.length, 4)
})
test('Rust terminal refuses a truncated framed response and keeps previous numbering', async t => {
  const f = await fixture(t)
  assert.equal((await f.run(['list'])).code, 0)
  const before = await readFile(path.join(f.profile, 'terminal-list.json'), 'utf8')
  f.setResponse(req => req.socket.end('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n{"ok":true,"runs":[]}'))
  assert.notEqual((await f.run(['status'])).code, 0)
  assert.equal(await readFile(path.join(f.profile, 'terminal-list.json'), 'utf8'), before)
})
