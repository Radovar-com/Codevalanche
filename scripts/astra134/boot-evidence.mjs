/**
 * Production /studio browser evidence. This drives the real built page and APIs;
 * it does not emulate the Tauri shell, native startup, or account restoration.
 * CDP supplies the actual changed compositor frames; requestAnimationFrame
 * observations provide a separate semantic check and are not called screenshots.
 *
 * node scripts/astra134/boot-evidence.mjs --output audit/ASTRA-134/before --runs 3
 * node scripts/astra134/boot-evidence.mjs --output audit/ASTRA-134/after --runs 3 --baseline audit/ASTRA-134/before/report.json
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { chromium } from '@playwright/test'

import { assessBootCapture, projectDemandHostState, nextFixtureSnapshotRevision } from '../astra129/boot-evidence-contract.mjs'
import { compareFcp, median } from './boot-evidence-contract.mjs'
import { prepareNodeStartupProfile } from './node-startup-profile.mjs'

const options = { output: 'audit/ASTRA-134/before', runs: 3, baseline: null, cases: null, timeout: 60000,
  profile: '0', 'node-profile': '0', host: null, 'static-root': 'desktop/studio-static/out', 'server-root': '.next/standalone' }
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, '')
  assert.ok(Object.hasOwn(options, name), `Unknown option: ${name}`)
  options[name] = ['runs', 'timeout'].includes(name) ? Number(process.argv[i + 1]) : process.argv[i + 1]
}
assert.ok(Number.isInteger(options.runs) && options.runs > 0)
const worktree = process.cwd()
const output = path.resolve(options.output)
await fs.mkdir(output, { recursive: true })
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'astra129-boot-'))
const secret = crypto.randomBytes(32).toString('hex')
const launchToken = crypto.randomBytes(32).toString('hex')
const tenantA = 'local-dev'
const tenantB = 'acct-0123456789abcdef'
const environment = { ...process.env,
  NODE_ENV: 'production',
  CODEVALANCHE_WORKSPACE_ROOT: path.join(scratch, 'workspaces'),
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(scratch, 'user-data'),
  CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(scratch, 'agent-events'),
  CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(scratch, 'settings.json'),
  CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1',
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(scratch, 'audit'),
  CODEVALANCHE_WORKSPACE_GIT_INIT: '0',
  CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie',
  CODEVALANCHE_SESSION_SECRET: secret,
  CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launchToken,
  MANAGED_ENGINE_DISABLE_SIDECAR: '1',
  OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '', DEEPSEEK_API_KEY: '', ZAI_API_KEY: '', E2B_API_KEY: '',
}
delete environment.CODEVALANCHE_ALLOW_LOCAL_DEV

function cookie(tenantId) {
  const claims = { tenantId, userId: 'local-user', displayName: 'Astra 129 isolated fixture',
    email: 'astra129@example.test', groups: [], provider: 'codevalanche-desktop', source: 'local-dev', sourceVersion: null,
    expiresAt: new Date(Date.now() + 3600000).toISOString() }
  const payload = Buffer.from(JSON.stringify({ claims, jti: crypto.randomUUID(), issuedAtMs: Date.now() })).toString('base64url')
  return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`
}
const cookies = new Map([[tenantA, cookie(tenantA)], [tenantB, cookie(tenantB)]])
async function freePort() {
  const listener = net.createServer()
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve) })
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  return port
}
async function startServer(label) {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const log = []
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: worktree, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
  const spawnedAt = performance.now()
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Production server startup timed out')), 60000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Production server exited ${code}: ${log.join('')}`)) })
    child.stdout.on('data', data => {
      log.push(String(data))
      if (String(data).includes('Ready in')) { clearTimeout(timer); resolve() }
    })
    child.stderr.on('data', data => log.push(String(data)))
  })
  return { child, origin, readyMs: performance.now() - spawnedAt, async stop() {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(timer)
    }
    await fs.writeFile(path.join(output, `${label}.server.log`), log.join(''))
  } }
}
async function startDemandHost(label, tenantId) {
  const controlFile = path.join(scratch, `${label}.control.json`)
  const stateFile = path.join(scratch, `${label}.state.json`)
  const log = []
  const nodeProfileDirectory = path.join(output, `${label}-node-profile`)
  const nodeProfiler = options['node-profile'] === '1'
    ? prepareNodeStartupProfile({ port: await freePort(), directory: nodeProfileDirectory, timeoutMs: options.timeout })
    : null
  const child = spawn(path.resolve(options.host), ['--node', process.execPath,
    '--server-root', path.resolve(options['server-root']), '--static-root', path.resolve(options['static-root']),
    '--control-file', controlFile, '--state-file', stateFile], {
    cwd: worktree, env: { ...environment, ...(nodeProfiler ? { NODE_OPTIONS: `${environment.NODE_OPTIONS ?? ''} ${nodeProfiler.nodeOptions}`.trim() } : {}), ASTRA129_FIXTURE_SESSION_COOKIE: cookies.get(tenantId) }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => log.push(String(data)))
  let spawnError
  child.on('error', error => { spawnError = error })
  const started = performance.now()
  let control
  while (performance.now() - started < options.timeout) {
    if (spawnError) throw spawnError
    if (child.exitCode !== null) throw new Error(`Rust demand host exited ${child.exitCode}: ${log.join('')}`)
    try { control = JSON.parse(await fs.readFile(controlFile, 'utf8')); break } catch { /* Wait for atomic control publication. */ }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  if (!control) { child.kill('SIGTERM'); throw new Error('Rust demand host did not publish its private control file') }
  assert.ok(control.origin && control.hostCapability, 'Demand host control must include origin and a private capability')
  assert.equal(control.nodePid, 0, 'the static host must become ready before Node starts')
  const lifecycle = [{ at: 0, event: 'host-ready', nodePid: control.nodePid ?? null }]
  let previousState = ''
  let reading = false
  const recordState = async event => {
    if (reading) return
    reading = true
    try {
      const raw = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      // Project only these public lifecycle facts. Never persist the control
      // file, cookie, capability, bootstrap URL, or arbitrary host state.
      const state = projectDemandHostState(raw)
      const signature = JSON.stringify(state)
      if (signature !== previousState || event) lifecycle.push({ at: performance.now() - started, event: event ?? 'state-change', ...state })
      previousState = signature
    } catch { /* A missing state sample is left missing, never guessed. */ }
    finally { reading = false }
  }
  const timer = setInterval(() => void recordState(), 100)
  return { child, origin: control.origin, hostCapability: control.hostCapability, readyMs: performance.now() - started, lifecycle, recordState,
    collectNodeProfile: nodeProfiler ? () => nodeProfiler.collect() : undefined,
    async stop() {
      clearInterval(timer)
      nodeProfiler?.cancel()
      await recordState('before-stop')
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve))
        child.stdin.write('stop\n')
        const fallback = setTimeout(() => child.kill('SIGTERM'), 5000)
        const lastResort = setTimeout(() => child.kill('SIGKILL'), 10000)
        await exited
        clearTimeout(fallback)
        clearTimeout(lastResort)
      }
      let publicLog = log.join('')
      for (const privateValue of [control.hostCapability, control.bootstrapUrl, ...cookies.values(), launchToken, secret]) {
        if (privateValue) publicLog = publicLog.replaceAll(privateValue, '[redacted fixture capability]')
      }
      await fs.writeFile(path.join(output, `${label}.server.log`), publicLog)
    },
  }
}
async function api(origin, tenantId, route, method = 'GET', body) {
  const response = await fetch(`${origin}${route}`, { method,
    headers: { cookie: `codevalanche_session=${cookies.get(tenantId)}`, 'x-codevalanche-desktop-launch-token': launchToken,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const answer = await response.json()
  assert.ok(response.ok && answer.ok, `${method} ${route}: ${response.status} ${JSON.stringify(answer)}`)
  return answer
}
const route = (workspace, conversation) => `/studio?workspaceId=${encodeURIComponent(workspace.id)}${conversation ? `&conversationId=${encodeURIComponent(conversation.id ?? conversation)}` : ''}`
async function seed(origin) {
  async function workspace(tenant, name) {
    const rootDir = path.join(scratch, 'projects', name.replace(/\W/g, '-'))
    await fs.mkdir(rootDir, { recursive: true })
    await fs.writeFile(path.join(rootDir, 'README.md'), `# ${name}\n`)
    return (await api(origin, tenant, '/api/codevalanche/workspaces', 'POST', { name, rootDir, brief: `Recorded intent for ${name}`, templateId: 'general_code_project', fidelityMode: 'close' })).workspace
  }
  async function conversation(tenant, project, title, marker) {
    const created = (await api(origin, tenant, `/api/codevalanche/workspaces/${project.id}/conversations`, 'POST', { title })).conversation
    await api(origin, tenant, `/api/codevalanche/workspaces/${project.id}/conversations/${created.id}/messages`, 'POST', {
      messages: [{ id: `astra129-${crypto.randomUUID()}`, role: 'assistant', title: 'Assistant', body: marker, createdAt: new Date().toISOString(), modelId: '' }],
    })
    return created
  }
  const keptWorkspace = await workspace(tenantA, 'Astra129 kept project')
  const kept = await conversation(tenantA, keptWorkspace, 'Astra129 kept conversation', 'ASTRA129_KEPT_TRANSCRIPT')
  const recent = await conversation(tenantA, keptWorkspace, 'Astra129 recent fallback', 'ASTRA129_RECENT_TRANSCRIPT')
  const archived = await conversation(tenantA, keptWorkspace, 'Astra129 archived conversation', 'ASTRA129_ARCHIVED_TRANSCRIPT')
  await api(origin, tenantA, `/api/codevalanche/workspaces/${keptWorkspace.id}/conversations/${archived.id}`, 'PATCH', { archived: true })
  const deletedConversation = await conversation(tenantA, keptWorkspace, 'Astra129 deleted conversation', 'ASTRA129_DELETED_TRANSCRIPT')
  await api(origin, tenantA, `/api/codevalanche/workspaces/${keptWorkspace.id}/conversations/${deletedConversation.id}`, 'DELETE')
  const defaultWorkspace = await workspace(tenantA, 'Astra129 wrong default project')
  const wrong = await conversation(tenantA, defaultWorkspace, 'Astra129 wrong default conversation', 'ASTRA129_WRONG_TRANSCRIPT')
  const removedWorkspace = await workspace(tenantA, 'Astra129 removed project')
  await api(origin, tenantA, `/api/codevalanche/workspaces/${removedWorkspace.id}`, 'DELETE')
  const foreignWorkspace = await workspace(tenantB, 'Astra129 other tenant project')
  const foreign = await conversation(tenantB, foreignWorkspace, 'Astra129 other tenant conversation', 'ASTRA129_FOREIGN_TRANSCRIPT')
  const lists = await Promise.all([tenantA, tenantB].map(tenant => api(origin, tenant, '/api/codevalanche/workspaces')))
  assert.equal(lists[0].workspaces[0].id, defaultWorkspace.id, 'fixture must make the wrong project the implicit fallback')
  assert.ok(!lists[0].workspaces.some(row => row.id === foreignWorkspace.id), 'real tenant API must isolate the fixture')
  assert.ok(!lists[1].workspaces.some(row => row.id === keptWorkspace.id), 'other tenant API must isolate the fixture')
  return { keptWorkspace, kept, recent, archived, deletedConversation, defaultWorkspace, wrong, removedWorkspace, foreignWorkspace, foreign }
}

let snapshotRevision = 100000
const fixtureSnapshotTakeovers = []
async function remember(origin, fixture, tenantId = tenantA, workspace = fixture.keptWorkspace, conversation = fixture.kept) {
  // The engine lets go of another writer's record only to a save that names it.
  let takeOver
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = snapshotRevision++
    const result = await api(origin, tenantId, '/api/codevalanche-desktop/session-recovery/snapshot', 'PUT', {
      schemaVersion: 1, revision, savedAt: new Date().toISOString(), writerId: 'astra129-evidence', tenantId,
      project: { workspaceId: workspace.id, workspaceRoot: workspace.rootDir, label: workspace.name },
      conversationId: conversation?.id ?? null, draft: null, run: null, takeOver,
    })
    const retryRevision = nextFixtureSnapshotRevision(revision, result)
    if (retryRevision === null) return
    fixtureSnapshotTakeovers.push({ tenantId, attemptedRevision: revision, state: result.state, storedRevision: result.stored.revision, retryRevision })
    snapshotRevision = retryRevision
    takeOver = { writerId: result.stored.writerId, revision: result.stored.revision }
  }
  throw new Error('Fixture snapshot kept changing after all measured browser processes stopped')
}

function installObserver() {
  const evidence = window.__astra129Evidence = { samples: [], paints: [], requests: [], cls: 0 }
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) evidence.paints.push({ name: entry.name, startTime: entry.startTime })
  }).observe({ type: 'paint', buffered: true })
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) if (!entry.hadRecentInput) evidence.cls += entry.value
  }).observe({ type: 'layout-shift', buffered: true })
  const originalFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const request = { url: typeof input === 'string' ? input : input?.url ?? String(input), start: performance.now(), end: null, status: null, method: init?.method ?? 'GET' }
    evidence.requests.push(request)
    return originalFetch(input, init).then(response => { request.end = performance.now(); request.status = response.status; return response }, error => { request.end = performance.now(); request.status = 'error'; throw error })
  }
  const dimensions = element => element && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0
  let last = ''
  function sample() {
    const cover = document.querySelector('[data-codevalanche-boot-gate]')
    // A fading cover already exposes the surface behind it. Only an opaque
    // cover exempts an intermediate title from the no-flash assertion.
    const covered = Boolean(cover && dimensions(cover) && Number(getComputedStyle(cover).opacity) >= 0.999)
    const headers = [...document.querySelectorAll('h1')].filter(element => !element.closest('[data-testid="codevalanche-studio-conversation-sidebar"]'))
    const header = headers.find(dimensions)
    const editor = document.querySelector('textarea[data-codevalanche-keyboard-surface="composer"]')
    const messages = [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"], [data-testid="studio-chat-message-user"]')].map(element => element.textContent)
    const selectedLinks = [...document.querySelectorAll('[aria-current="page"][href]')].map(element => element.getAttribute('href'))
    const row = { at: performance.now(), covered, coverPhase: cover?.getAttribute('data-codevalanche-boot-gate') ?? null,
      title: header?.textContent?.trim() ?? null, messages, selectedLinks, href: location.pathname + location.search,
      composer: Boolean(editor && dimensions(editor)), disabled: Boolean(editor?.disabled), inert: Boolean(editor?.closest('[inert]')),
      readOnly: Boolean(editor?.readOnly || document.querySelector('[data-testid="codevalanche-composer-read-only-notice"]')),
      theme: document.documentElement.className, background: getComputedStyle(document.documentElement).backgroundColor,
    }
    const signature = JSON.stringify({ ...row, at: 0 })
    // Changes are retained; the rAF clock still examines every animation frame.
    if (signature !== last) {
      evidence.samples.push(row)
      window.__astra129RecordFrame?.({ ...row, timeOrigin: performance.timeOrigin })
      last = signature
    }
    window.__astra129LastFrame = row
    requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

function escapeHtml(value) { return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;') }
function firstExactSurfaceMs(capture) {
  const expected = capture.expected
  return capture.samples?.find(sample => !sample.covered && !sample.inert && (expected.readOnly || !sample.disabled) && sample.composer && sample.title === expected.title
    && (expected.draft || sample.messages.some(message => message.includes(expected.message))))?.at ?? null
}
async function capture(browser, server, specification, index) {
  const name = `${specification.name}-${index}`
  const directory = path.join(output, name)
  await fs.mkdir(path.join(directory, 'frames'), { recursive: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1,
    extraHTTPHeaders: { 'x-codevalanche-desktop-launch-token': launchToken,
      ...(server.hostCapability ? { 'x-codevalanche-proxy-host-capability': server.hostCapability } : {}) } })
  await context.addCookies([{ name: 'codevalanche_session', value: cookies.get(specification.tenant ?? tenantA), url: server.origin, httpOnly: true, sameSite: 'Lax' }])
  await context.addInitScript(installObserver)
  const page = await context.newPage()
  const documentSamples = []
  await page.exposeFunction('__astra129RecordFrame', sample => documentSamples.push(sample))
  const errors = []
  const consoleErrors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  const documentResponses = []
  page.on('response', response => {
    if (response.request().isNavigationRequest() && response.request().frame() === page.mainFrame()) {
      documentResponses.push({ url: response.url(), status: response.status() })
      void server.recordState?.('document-response')
    }
  })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Page.enable')
  const network = []
  await cdp.send('Network.enable')
  const networkById = new Map()
  cdp.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url)
    if (url.origin !== server.origin) return
    const row = { id: event.requestId, url: url.pathname + url.search, method: event.request.method,
      start: event.timestamp, type: event.type, initiator: event.initiator.type }
    network.push(row); networkById.set(event.requestId, row)
  })
  cdp.on('Network.responseReceived', event => {
    const row = networkById.get(event.requestId)
    if (row) Object.assign(row, { status: event.response.status, response: event.timestamp, timing: event.response.timing })
  })
  cdp.on('Network.loadingFinished', event => {
    const row = networkById.get(event.requestId)
    if (row) Object.assign(row, { end: event.timestamp, bytes: event.encodedDataLength })
  })
  cdp.on('Network.loadingFailed', event => {
    const row = networkById.get(event.requestId)
    if (row) Object.assign(row, { end: event.timestamp, error: event.errorText })
  })
  if (options.profile === '1') {
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.start')
  }
  const frames = []
  const writes = []
  cdp.on('Page.screencastFrame', event => {
    const file = `frames/${String(frames.length).padStart(5, '0')}.png`
    frames.push({ file, ...event.metadata })
    // Acknowledge immediately so disk writes do not throttle Chromium's stream.
    void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
    writes.push(fs.writeFile(path.join(directory, file), Buffer.from(event.data, 'base64')))
  })
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: 1280, maxHeight: 900 })
  let answer
  let typingVerified = false
  let failure
  try {
    const response = await page.goto(`${server.origin}${specification.route}`, { waitUntil: 'domcontentloaded', timeout: options.timeout })
    await page.waitForFunction(({ title, message, draft, readOnly }) => {
      const row = window.__astra129LastFrame
      return row && !row.covered && !row.inert && (readOnly || !row.disabled) && row.composer && row.title === title && (draft || row.messages.some(text => text.includes(message)))
    }, specification.expected, { timeout: options.timeout })
    if (options.profile === '1') {
      const { profile } = await cdp.send('Profiler.stop')
      await fs.writeFile(path.join(directory, 'browser.cpuprofile'), JSON.stringify(profile))
    }
    await server.collectNodeProfile?.()
    if (!specification.expected.readOnly) {
      const editor = page.locator('textarea[data-codevalanche-keyboard-surface="composer"]')
      await editor.click()
      await editor.pressSequentially('ASTRA134_READY_TO_TYPE')
      assert.equal(await editor.inputValue(), 'ASTRA134_READY_TO_TYPE')
      typingVerified = true
      await editor.fill('')
    }
    // Keep observing late redirects and state replacement beyond the first usable frame.
    await page.waitForTimeout(1000)
    answer = { documentStatus: response?.status() ?? null, ...(await page.evaluate(() => ({
      ...window.__astra129Evidence, final: window.__astra129LastFrame,
      fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      timeOrigin: performance.timeOrigin,
    }))) }
    await page.screenshot({ path: path.join(directory, 'final.png') })
  } catch (error) {
    failure = String(error?.stack ?? error)
    const observed = await page.evaluate(() => ({ ...window.__astra129Evidence, final: window.__astra129LastFrame,
      fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null, timeOrigin: performance.timeOrigin })).catch(() => ({}))
    answer = { documentStatus: documentResponses.at(-1)?.status ?? null, ...observed }
    await page.screenshot({ path: path.join(directory, 'failure.png') }).catch(() => {})
  } finally {
    await cdp.send('Page.stopScreencast').catch(() => {})
    await Promise.all(writes)
    await context.close()
  }
  const result = { name: specification.name, index, route: specification.route, expected: specification.expected,
    ...answer, samples: documentSamples.length ? documentSamples : answer.samples,
    network,
    frames: frames.map(frame => ({ ...frame, navigationMs: frame.timestamp ? frame.timestamp * 1000 - answer.timeOrigin : null })),
    errors, consoleErrors, documentResponses, typingVerified, serverReadyMs: server.readyMs, failure,
    ...(server.lifecycle ? { lifecycle: server.lifecycle } : {}) }
  result.failures = [...(failure ? [failure] : []), ...assessBootCapture(result, specification.expected)]
  result.firstExactSurfaceMs = firstExactSurfaceMs(result)
  await fs.writeFile(path.join(directory, 'capture.json'), JSON.stringify(result, null, 2) + '\n')
  await fs.writeFile(path.join(directory, 'filmstrip.html'), `<!doctype html><meta charset="utf-8"><title>${escapeHtml(name)}</title><style>body{font:14px system-ui;margin:24px}figure{display:inline-block;width:400px;margin:8px}img{width:100%;border:1px solid #888}pre{white-space:pre-wrap}</style><h1>${escapeHtml(name)}</h1><p>Actual PNG compositor frames emitted by Chrome DevTools Page.screencastFrame, everyNthFrame=1. Unchanged frames are not emitted; this stream is not a native Tauri recording. Times are relative to this document's navigation time origin.</p><p>FCP: ${result.fcpMs ?? 'unavailable'} ms. <a href="capture.json">Raw measurements and frame metadata</a></p>${result.frames.map(frame => `<figure><a href="${frame.file}"><img src="${frame.file}" loading="lazy"></a><figcaption>${escapeHtml(frame.file)} · ${Math.round(frame.navigationMs ?? 0)} ms</figcaption></figure>`).join('')}`)
  console.log(JSON.stringify({ case: name, fcpMs: result.fcpMs, frames: result.frames.length, failures: result.failures.length }))
  return result
}

const artifactFiles = ['BUILD_ID', 'server/app/studio/page.js', 'server/app/studio/page_client-reference-manifest.js']
const artifact = {}
for (const file of artifactFiles) {
  const bytes = await fs.readFile(path.join(worktree, '.next', file))
  artifact[file] = { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
    ...(file === 'BUILD_ID' ? { value: bytes.toString('utf8').trim() } : {}) }
}
const report = { schemaVersion: 1, revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim(), artifact,
  generatedAt: new Date().toISOString(), profiling: { browser: options.profile === '1', node: options['node-profile'] === '1' }, instrument: options.host
    ? 'production Rust static-serving module + actual demand proxy/supervisor in a headless fixture host, Playwright Chromium; Node process-cold + fresh browser context; Chromium process reused; OS file cache uncontrolled'
    : 'real production Next /studio in Playwright Chromium, Node process-cold + fresh browser context; Chromium process reused; OS file cache uncontrolled',
  limitations: ['This does not measure native Tauri startup, IPC, native account re-establishment, or installed app FCP.', 'CDP emits changed compositor frames, not duplicate display refreshes; semantic rAF observations are recorded separately.', 'Fixtures and signed cookies belong to a temporary isolated profile; all page and API implementations are the production build.'],
  cases: [], fixtureSnapshotTakeovers }
if (options.host) {
  report.frontendArtifact = {}
  for (const file of ['studio.html', 'studio-static-manifest.json']) {
    const bytes = await fs.readFile(path.resolve(options['static-root'], file))
    report.frontendArtifact[file] = { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
  }
  const bytes = await fs.readFile(path.resolve(options.host))
  report.fixtureHost = { binary: path.relative(worktree, path.resolve(options.host)), sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
}
report.sourceFiles = {}
for (const file of ['app/studio/page.tsx', 'app/studio/_components/CodevalancheStudioShell.tsx', 'app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts', 'app/studio/_components/boot/CodevalancheStudioClientBootstrap.tsx', 'desktop/studio-static/components/StaticStudioRendererPreferencesGate.tsx']) {
  const committed = execFileSync('git', ['show', `${report.revision}:${file}`], { cwd: worktree })
  const current = await fs.readFile(path.join(worktree, file))
  report.sourceFiles[file] = {
    atRecordedRevisionSha256: crypto.createHash('sha256').update(committed).digest('hex'),
    worktreeAtCaptureSha256: crypto.createHash('sha256').update(current).digest('hex'),
  }
}
let browser
let activeServer
try {
  browser = await chromium.launch({ headless: true })
  report.browser = browser.version()
  activeServer = await startServer('seed')
  const fixture = await seed(activeServer.origin)
  await remember(activeServer.origin, fixture)
  await activeServer.stop()
  activeServer = null
  await fs.writeFile(path.join(output, 'fixture.json'), JSON.stringify(fixture, null, 2) + '\n')
  const forbidden = ['ASTRA129_WRONG_TRANSCRIPT', 'ASTRA129_FOREIGN_TRANSCRIPT', 'ASTRA129_DELETED_TRANSCRIPT', 'ASTRA129_RECENT_TRANSCRIPT']
  const kept = { title: fixture.kept.title, message: 'ASTRA129_KEPT_TRANSCRIPT', forbiddenMessages: forbidden, readOnly: false,
    workspaceId: fixture.keptWorkspace.id, conversationId: fixture.kept.id }
  const specifications = [
    { name: 'restore', route: '/studio', expected: kept },
    { name: 'explicit', route: route(fixture.defaultWorkspace, fixture.wrong), expected: { title: fixture.wrong.title, message: 'ASTRA129_WRONG_TRANSCRIPT', forbiddenMessages: ['ASTRA129_KEPT_TRANSCRIPT', 'ASTRA129_FOREIGN_TRANSCRIPT'], readOnly: false, workspaceId: fixture.defaultWorkspace.id, conversationId: fixture.wrong.id } },
    { name: 'archived', route: route(fixture.keptWorkspace, fixture.archived), expected: { title: fixture.archived.title, message: 'ASTRA129_ARCHIVED_TRANSCRIPT', forbiddenMessages: forbidden, readOnly: true, workspaceId: fixture.keptWorkspace.id, conversationId: fixture.archived.id } },
    { name: 'draft', route: route(fixture.keptWorkspace, 'draft-new') + '&projectScoped=1', expected: { title: null, draft: true, forbiddenMessages: [...forbidden, 'ASTRA129_KEPT_TRANSCRIPT'], workspaceId: fixture.keptWorkspace.id, conversationId: 'draft-new' } },
    { name: 'deleted-conversation', route: route(fixture.keptWorkspace, fixture.deletedConversation), expected: { title: fixture.recent.title, message: 'ASTRA129_RECENT_TRANSCRIPT', forbiddenMessages: ['ASTRA129_DELETED_TRANSCRIPT', 'ASTRA129_WRONG_TRANSCRIPT'], readOnly: false, workspaceId: fixture.keptWorkspace.id, conversationId: fixture.recent.id } },
    { name: 'deleted-workspace', route: route(fixture.removedWorkspace), expected: kept },
    { name: 'stale-restore', route: '/studio', stale: true, expected: { title: fixture.wrong.title, message: 'ASTRA129_WRONG_TRANSCRIPT', forbiddenMessages: ['ASTRA129_DELETED_TRANSCRIPT', 'ASTRA129_KEPT_TRANSCRIPT'], readOnly: false, workspaceId: fixture.defaultWorkspace.id, conversationId: fixture.wrong.id } },
    { name: 'tenant-isolation', route: '/studio', tenant: tenantB, expected: { title: fixture.foreign.title, message: 'ASTRA129_FOREIGN_TRANSCRIPT', forbiddenMessages: ['ASTRA129_KEPT_TRANSCRIPT', 'ASTRA129_WRONG_TRANSCRIPT'], readOnly: false, workspaceId: fixture.foreignWorkspace.id, conversationId: fixture.foreign.id } },
  ].filter(specification => !options.cases || options.cases.split(',').includes(specification.name))
  for (const specification of specifications) {
    const runs = specification.name === 'restore' ? options.runs : 1
    for (let index = 0; index < runs; index++) {
      // Snapshot setup runs on a separate server, preserving a fresh Node process
      // for the document measurement rather than warming its read paths first.
      activeServer = await startServer(`${specification.name}-${index}-setup`)
      await remember(activeServer.origin, fixture, tenantA, specification.stale ? fixture.removedWorkspace : fixture.keptWorkspace, fixture.kept)
      await activeServer.stop()
      activeServer = options.host
        ? await startDemandHost(`${specification.name}-${index}`, specification.tenant ?? tenantA)
        : await startServer(`${specification.name}-${index}`)
      report.cases.push(await capture(browser, activeServer, specification, index))
      await activeServer.stop()
      activeServer = null
      await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    }
  }
  if (options.baseline) {
    const baseline = JSON.parse(await fs.readFile(options.baseline, 'utf8'))
    report.fcpComparison = compareFcp(baseline, report)
    const restored = value => value.cases.filter(sample => sample.name === 'restore').map(firstExactSurfaceMs)
    const before = restored(baseline)
    const after = restored(report)
    report.firstExactSurfaceComparison = { before, after, beforeMedianMs: median(before), afterMedianMs: median(after), deltaMs: median(after) - median(before),
      meaning: 'First semantic animation-frame observation of the exact conversation uncovered with its composer present and not inert; separate from browser FCP.' }
  }
  report.passed = report.cases.length > 0 && report.cases.every(sample => sample.failures.length === 0) && (!report.fcpComparison || report.fcpComparison.passed)
} catch (error) {
  report.fatal = String(error?.stack ?? error)
  report.passed = false
} finally {
  if (activeServer) await activeServer.stop().catch(() => {})
  if (browser) await browser.close()
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  await fs.writeFile(path.join(output, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Astra129 boot evidence</title><style>body{font:16px system-ui;max-width:1100px;margin:32px auto}td,th{text-align:left;padding:10px;border-bottom:1px solid #ccc}pre{white-space:pre-wrap}</style><h1>Astra129 production browser boot evidence</h1><p>${escapeHtml(report.instrument)}</p><p>Revision ${escapeHtml(report.revision)} · ${escapeHtml(report.browser ?? '')}</p><p><a href="report.json">Raw report</a></p><table><tr><th>Case</th><th>FCP ms</th><th>Exact surface ms</th><th>Actual frames</th><th>Result</th></tr>${report.cases.map(sample => `<tr><td><a href="${sample.name}-${sample.index}/filmstrip.html">${sample.name}-${sample.index}</a></td><td>${sample.fcpMs ?? 'missing'}</td><td>${sample.firstExactSurfaceMs ?? firstExactSurfaceMs(sample) ?? 'missing'}</td><td>${sample.frames.length}</td><td>${sample.failures.length ? escapeHtml(sample.failures.join('; ')) : 'passed'}</td></tr>`).join('')}</table><pre>${escapeHtml(JSON.stringify({ limitations: report.limitations, fcpComparison: report.fcpComparison, firstExactSurfaceComparison: report.firstExactSurfaceComparison, fatal: report.fatal }, null, 2))}</pre>`)
  await fs.rm(scratch, { recursive: true, force: true })
}
if (!report.passed) {
  console.error(report.fatal ?? `Boot evidence failed. Inspect ${path.join(output, 'report.json')}`)
  process.exitCode = 1
}
