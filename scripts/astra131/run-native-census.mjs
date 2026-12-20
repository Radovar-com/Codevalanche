/** Astra131 native-route census: the astra126 full chat (production Next,
 * Chromium, deterministic Claude fixture) through the production Rust proxy of
 * the evidence host, with the ingress and native-routes flags, in eager and in
 * demand mode. Acceptance is 600 s idle + 600 s chat per lane.
 * node --experimental-strip-types scripts/astra131/run-native-census.mjs <output-directory>
 * ASTRA126_IDLE_MS / ASTRA126_CHAT_MS permit short smoke runs, labelled non-acceptance.
 * ASTRA131_CENSUS_LANES picks lanes (default `eager,demand`; `eager-off`/`demand-off` keep the native routes off).
 */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto, { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { createApiRequestCensus } from '../measure-api-requests.mjs'
import { findStandaloneRoot } from '../measure-resources.mjs'
import { installDesktopFixture } from '../astra-58/bridges.mjs'
import { createDefaultCodevalancheDesktopSettings } from '../../lib/desktop/codevalancheDesktopSettings.ts'
import { prepareMeasurementClaude } from '../astra126/full-chat/setup.mjs'
import { startMeasurementShell } from '../astra126/full-chat/shell.mjs'
import { ensureMeasurementCustodyProbe } from '../astra126/full-chat/custody-build.mjs'
import { assertCompletedChat, serverErrorRecords } from '../astra126/full-chat/completion.mjs'
import { sampleResources, summarizeResources } from '../astra126/measurement.mjs'
import { nativeIngressSample } from './ownership-contract.mjs'
import { ALIAS_PATHS, CENSUS_SCHEMA, MIGRATED_ROUTES, NOTICES_UNAVAILABLE_BODY, PROBE_HEADER, assessLane, browserHostBinary, compareFlagOff, laneEnvironment,
  parseLanes, parseNodeLog, parseShellLog, probeCensus, projectHostNativeCounters, routeWindow, startLiveStateCallbackFront } from './native-census-contract.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
const outputDir = path.resolve(process.argv[2] || 'test-results/astra131/native-census')
const serverRoot = path.resolve(process.env.MEASURE_SERVER_ROOT || findStandaloneRoot())
const idleMs = Number(process.env.ASTRA126_IDLE_MS || 600000), chatMs = Number(process.env.ASTRA126_CHAT_MS || 600000)
const messageIntervalMs = Number(process.env.ASTRA126_MESSAGE_INTERVAL_MS || 30000)
const probeIterations = Number(process.env.ASTRA131_PROBE_ITERATIONS || 3)
const lanes = parseLanes(process.env.ASTRA131_CENSUS_LANES)
const hostBinary = browserHostBinary()
const staticRoot = process.env.ASTRA131_STATIC_ROOT ? path.resolve(process.env.ASTRA131_STATIC_ROOT) : null
const clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
assert.equal(process.platform, 'linux', 'resource sampling and the sidecar port read /proc; Windows/macOS require native runs')
assert.ok(existsSync(path.join(serverRoot, 'server.js')), 'build standalone first')
assert.ok(existsSync(hostBinary), `evidence host missing: ${hostBinary}`)
assert.ok([idleMs, chatMs, messageIntervalMs].every(value => Number.isFinite(value) && value > 0))
assert.ok(Number.isSafeInteger(probeIterations) && probeIterations > 0)
const nativeHost = path.resolve(process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH || 'desktop/native/rust/target/release/codevalanche-native-host')
const fsProbe = path.resolve(process.env.CODEVALANCHE_CONTAINED_FS_PROBE_EXE || 'desktop/native/rust/target/release/codevalanche-contained-fs-probe')
assert.ok(existsSync(nativeHost), 'native host missing')
assert.ok(existsSync(fsProbe), 'contained filesystem probe missing')
await mkdir(outputDir, { recursive: true })
const custodyExecutable = ensureMeasurementCustodyProbe()
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const hashFile = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const report = { schema: CENSUS_SCHEMA, status: 'RUNNING', revision, node: process.version, platform: process.platform,
  artifacts: { buildId: (await readFile(path.join(serverRoot, '.next/BUILD_ID'), 'utf8')).trim(), serverJsSha256: await hashFile(path.join(serverRoot, 'server.js')),
    hostSha256: await hashFile(hostBinary), nativeHostSha256: await hashFile(nativeHost) },
  requestedIdleMs: idleMs, requestedChatMs: chatMs, messageIntervalMs, probeIterations, lanes: [],
  limitations: ['Chromium replaces the Tauri WebView and the evidence host replaces the installed shell; Windows and macOS: NERULAT.',
    'The lifecycle callback is the astra126 signed shell fixture behind a measurement front. The evidence host instantiates no lifecycle control: the front verifies each live-state message and hands it to the host, which applies it to the proxy\'s register with the production handle_callback.',
    'Relay reasons come from rate-limited shell log lines (once per reason per minute); a reception is mapped to the newest line of its route, else of any route, in the minute before it.',
    'answeredWithoutNode in a window is derived (browser answers below 400 minus proxied Node answers below 400); the focused probe correlates each request by serial and counts a shell refusal as refusedByShell, never as native.',
    'CPU is user+system observed in /proc; RSS/PSS are sampled. Resource figures are observations, not causal claims.'] }
const save = () => writeFile(path.join(outputDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')

/** The evidence host keeps the sidecar port private; Node's own environment has it. */
async function sidecarOrigin(pid) {
  const environment = Object.fromEntries((await readFile(`/proc/${pid}/environ`, 'latin1')).split('\0').filter(Boolean).map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]))
  assert.ok(/^\d+$/u.test(environment.PORT ?? ''), 'sidecar port unavailable')
  return `http://${environment.HOSTNAME || '127.0.0.1'}:${environment.PORT}`
}

async function runLane(lane) {
  const directory = path.join(outputDir, lane.name)
  await mkdir(directory, { recursive: true })
  const profile = await mkdtemp(path.join(os.tmpdir(), 'astra131-census-'))
  const receiptFile = path.join(directory, 'node-receipts.jsonl'), nodeLogFile = path.join(profile, 'node.log')
  await writeFile(receiptFile, ''); await writeFile(nodeLogFile, '')
  const controlFile = path.join(profile, 'control.json'), stateFile = path.join(profile, 'state.json')
  const fakeClaudeEnv = await prepareMeasurementClaude(profile)
  const settings = createDefaultCodevalancheDesktopSettings()
  settings.providers = settings.providers.map(provider => ({ ...provider, enabled: provider.providerId === 'anthropic-cli', ...(provider.activation ? { activation: provider.providerId === 'anthropic-cli' ? 'enabled' : 'disabled' } : {}) }))
  settings.defaultProviderId = 'anthropic-cli'
  settings.defaultModelId = 'claude:claude-sonnet-5'
  await writeFile(path.join(profile, 'settings.json'), JSON.stringify(settings))
  const commonEnv = { ...process.env, ...fakeClaudeEnv, CODEVALANCHE_DESKTOP_API_BACKEND: 'rust',
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, 'workspaces'),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, 'journal'), AI_USAGE_LEDGER_ROOT: path.join(profile, 'usage'),
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: nativeHost, CODEVALANCHE_CONTAINED_FS_PROBE_EXE: fsProbe,
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, 'audit'), MANAGED_ENGINE_DISABLE_SIDECAR: '1' }
  for (const key of Object.keys(commonEnv)) if (/^(?:GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|DEEPSEEK_API_KEY|ZAI_API_KEY|CREATOR_.*)$/u.test(key)) delete commonEnv[key]
  delete commonEnv.CODEVALANCHE_ALLOW_LOCAL_DEV
  const seedFile = path.join(profile, 'seed.json')
  const seeding = spawn(process.execPath, ['--experimental-strip-types', 'scripts/measure-resources-seed.mjs', seedFile, '20'], { env: { ...commonEnv, NODE_ENV: 'test' }, stdio: 'inherit' })
  assert.equal(await new Promise(resolve => seeding.once('exit', resolve)), 0, 'seeding failed')
  const seed = JSON.parse(await readFile(seedFile, 'utf8'))
  const secret = randomBytes(32).toString('hex'), launch = randomBytes(32).toString('hex'), admission = randomBytes(32).toString('hex')
  const capability = randomBytes(32).toString('hex'), generation = crypto.randomUUID()
  const shell = await startMeasurementShell({ capability, generation, profile, allowedExecutable: fakeClaudeEnv.CODEVALANCHE_CLAUDE_CLI_PATH, custodyExecutable })
  const front = await startLiveStateCallbackFront({ capability, target: shell.origin })
  const env = laneEnvironment(lane, { ...commonEnv, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie', CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch, CODEVALANCHE_DESKTOP_ADMISSION_SECRET: admission,
    ASTRA131_CENSUS_RECEIPTS: receiptFile, ASTRA131_CENSUS_NODE_LOG: nodeLogFile,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${pathToFileURL(path.resolve('scripts/astra131/census-observer.mjs')).href}`.trim() })
  const redact = text => String(text).replaceAll(secret, '[redacted]').replaceAll(launch, '[redacted]').replaceAll(admission, '[redacted]').replaceAll(capability, '[redacted]').replaceAll(profile, '[profile]')
  const result = { lane: lane.name, mode: lane.mode, nativeRoutes: lane.nativeRoutes, windows: [], lifecycle: [], actions: [], errors: [], probe: null }
  const args = [...(lane.mode === 'eager' ? ['--legacy'] : []), '--node', process.execPath, '--server-root', serverRoot, '--control-file', controlFile, '--state-file', stateFile,
    ...(lane.mode === 'demand' && staticRoot ? ['--static-root', staticRoot] : [])]
  const host = spawn(hostBinary, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let shellLog = '', browser, page, census, stop = false, sampler, watcher
  const client = [], samples = [], sent = []
  for (const stream of [host.stdout, host.stderr]) stream.on('data', data => { shellLog += redact(data) })
  const readState = async () => { try { return JSON.parse(await readFile(stateFile, 'utf8')) } catch { return null } }
  try {
    let control
    for (const deadline = performance.now() + 65000; performance.now() < deadline;) {
      assert.equal(host.exitCode, null, `evidence host exited: ${shellLog.slice(-4000)}`)
      try { control = JSON.parse(await readFile(controlFile, 'utf8')); break } catch {}
      await wait(25)
    }
    assert.ok(control?.origin, `evidence host did not become ready: ${shellLog.slice(-4000)}`)
    const origin = control.origin, proxyHeaders = { 'x-codevalanche-proxy-host-capability': control.hostCapability }
    if (control.liveStateOrigin) front.setLiveTarget(control.liveStateOrigin)
    // Every Node process the supervisor starts gets the lifecycle install the shell would send.
    let installedPid = null
    const install = async pid => {
      const sidecar = await sidecarOrigin(pid)
      const bootstrap = async body => {
        const response = await fetch(sidecar + '/api/codevalanche-desktop/backend-lifecycle/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'x-codevalanche-desktop-launch-token': launch, 'x-codevalanche-desktop-admission': admission }, body: JSON.stringify(body) })
        const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value
      }
      const challenge = await bootstrap({ action: 'challenge' })
      // As the shell's bootstrap: the generation is installed in the proxy's register first,
      // and Node is asked to publish only when a native route reads it.
      let liveState = false
      if (control.liveStateOrigin) {
        const begun = await fetch(control.liveStateOrigin + '/begin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ generation }) })
        assert.equal(begun.status, 200); liveState = (await begun.json()).readByProxy === true
      }
      await bootstrap({ action: 'install', protocolVersion: 1, instanceId: challenge.instanceId, callbackOrigin: front.origin, sidecarGeneration: generation, generationOrdinal: 1, capability, ...(liveState ? { liveState: true } : {}) })
      result.lifecycle.push({ event: 'installed', nodePid: pid, at: Date.now() })
    }
    watcher = (async () => {
      while (!stop) {
        const pid = (await readState())?.nodePid ?? null
        if (pid && pid !== installedPid) {
          try { await install(pid); installedPid = pid } catch (error) { result.errors.push('lifecycle install: ' + redact(error.message)); installedPid = pid }
        }
        await wait(250)
      }
    })()
    browser = await chromium.launch({ executablePath: process.env.ASTRA126_CHROMIUM || (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium'), headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] })
    result.browser = browser.version()
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, extraHTTPHeaders: proxyHeaders })
    await context.addInitScript(installDesktopFixture)
    census = createApiRequestCensus(context, { origin })
    const ledger = new WeakMap()
    context.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== new URL(origin).origin || !url.pathname.startsWith('/api/')) return
      const row = { method: request.method(), path: url.pathname, startedAt: Date.now(), status: null }
      client.push(row); ledger.set(request, row)
    })
    context.on('response', response => { const row = ledger.get(response.request()); if (row) row.status = response.status() })
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => result.errors.push(redact(error.message).slice(0, 500)))
    const project = seed.projects[0]
    assert.equal((await page.goto(`${origin}/studio?workspaceId=${project.id}&conversationId=${project.conversationIds[0]}`, { waitUntil: 'load', timeout: 120000 }))?.status(), 200)
    const composer = page.locator('#codevalanche-agent-composer textarea')
    await composer.waitFor({ state: 'visible', timeout: 120000 })
    await page.getByRole('button', { name: /AI model:/u }).click()
    const modelOption = page.getByRole('menuitemradio', { name: /Sonnet|Measurement Claude/u }).first()
    await modelOption.waitFor({ timeout: 30000 })
    await modelOption.click()
    await wait(5000)
    sampler = (async () => {
      let next = Date.now()
      while (!stop) {
        const nodePid = (await readState())?.nodePid ?? null
        const value = { at: Date.now(), nodePid, host: nativeIngressSample(await sampleResources(host.pid, clockTicks), host.pid), node: nodePid ? await sampleResources(nodePid, clockTicks) : { at: Date.now(), processes: [] } }
        samples.push(value); await appendFile(path.join(directory, 'resource-samples.jsonl'), JSON.stringify(value) + '\n')
        next += 1000; await wait(next - Date.now())
      }
    })()
    const phase = async (name, durationMs, drive) => {
      const startedAt = Date.now()
      census.beginPhase(name)
      const window = { name, startedAt, endedAt: null, requestedDurationMs: durationMs }
      result.windows.push(window)
      await drive(startedAt + durationMs)
      await wait(startedAt + durationMs - Date.now())
      window.endedAt = Date.now()
      const inside = samples.filter(row => row.at >= startedAt && row.at <= window.endedAt)
      if (inside.length >= 2) window.resources = { node: summarizeResources(inside.map(row => row.node)), hostCpuMs: (inside.at(-1).host?.cpuMs ?? NaN) - (inside[0].host?.cpuMs ?? NaN) }
      window.state = await readState()
      console.log(JSON.stringify({ lane: lane.name, phase: name, actualDurationMs: window.endedAt - startedAt }))
    }
    await phase('idle', idleMs, async () => {})
    await phase('chat', chatMs, async deadline => {
      let index = 0, next = Date.now()
      while (next < deadline) {
        await wait(next - Date.now())
        const n = ++index, startedAt = Date.now()
        await composer.fill(`ASTRA126-PROMPT-${n}: Explain the next implementation step and give a short TypeScript example.`)
        await composer.press('Enter')
        await page.getByText(`ASTRA126-ANSWER-${n}`, { exact: false }).first().waitFor({ timeout: 20000 })
        result.actions.push({ message: n, startedAt, visibleAnswerAt: Date.now() })
        next += messageIntervalMs
      }
    })
    census.beginPhase('verification')
    // A failed chat verification fails the lane, but the probe below still runs.
    try {
      const expected = Math.ceil(chatMs / messageIntervalMs), stats = shell.stats()
      const chatWindow = result.windows.find(row => row.name === 'chat')
      const receipts = (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      const runIds = [...new Set(receipts.filter(row => row.event === 'start' && row.startedAt >= chatWindow.startedAt && row.startedAt < chatWindow.endedAt).flatMap(row => /\/agent\/runs\/([^/]+)\/input$/u.exec(row.path)?.[1] ?? []))]
      const runs = []
      for (const runId of runIds) { const response = await context.request.get(origin + '/api/codevalanche-desktop/agent/runs/' + runId); assert.equal(response.status(), 200); runs.push(await response.json()) }
      const transcript = await (await context.request.get(`${origin}/api/codevalanche/workspaces/${project.id}/conversation?conversationId=${project.conversationIds[0]}&slice=1&limit=1000`)).json()
      assert.equal(transcript.ok, true)
      result.verification = assertCompletedChat({ expected, runIds, runs, entries: transcript.slice.conversationReport.entries, stats, serverErrors: serverErrorRecords(await readFile(nodeLogFile, 'utf8')), receipts, measuredStartAt: result.windows[0].startedAt })
    } catch (error) { result.errors.push('chat verification: ' + redact(error.message)) }
    // Focused probe: plain proxied GETs, each carrying a serial Node would record.
    await page.close(); page = null
    const probeStartedAt = Date.now()
    let serial = 0
    for (const route of [...MIGRATED_ROUTES.map(row => row.path), ...ALIAS_PATHS]) for (let i = 0; i < probeIterations; i++) {
      const row = { serial: ++serial, path: route, startedAt: Date.now(), status: null }
      sent.push(row)
      try {
        const response = await fetch(origin + route, { headers: { ...proxyHeaders, 'sec-fetch-site': 'same-origin', [PROBE_HEADER]: String(row.serial) } })
        const body = await response.text(); row.status = response.status
        if (route === '/api/codevalanche-desktop/third-party-notices') row.noticesUnavailable = body === NOTICES_UNAVAILABLE_BODY
        if (response.status >= 400) row.answer = body.slice(0, 200)
      } catch (error) { result.errors.push(`probe ${route}: ${error.message}`) }
    }
    await wait(500)
    result.probeWindow = { startedAt: probeStartedAt, endedAt: Date.now() }
  } catch (error) {
    await page?.screenshot({ path: path.join(directory, 'failure.png') }).catch(() => {})
    result.errors.push(redact(error.stack || error.message))
  } finally {
    stop = true
    await sampler?.catch(error => result.errors.push(redact(error.message)))
    await watcher?.catch(() => {})
    result.requestCensus = census?.finish() ?? null
    result.hostCounters = projectHostNativeCounters(await readState())
    await browser?.close().catch(() => {})
    const exited = new Promise(resolve => { if (host.exitCode !== null) resolve(); else host.once('exit', resolve) })
    host.stdin.end('stop\n'); const timeout = setTimeout(() => host.kill('SIGKILL'), 10000)
    await exited; clearTimeout(timeout)
    result.fixture = { shell: shell.stats(), front: front.stats() }
    await front.close(); await shell.close()
    const nodeLog = redact(await readFile(nodeLogFile, 'utf8').catch(() => ''))
    await writeFile(path.join(directory, 'host.log'), shellLog); await writeFile(path.join(directory, 'node.log'), nodeLog)
    const receipts = (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const { relays, leaseExpiries } = parseShellLog(shellLog)
    for (const window of result.windows.filter(row => row.endedAt)) Object.assign(window, routeWindow({ client, receipts, relays, window, mode: lane.mode, nativeRoutes: lane.nativeRoutes }))
    if (result.probeWindow) { result.probe = probeCensus({ sent, receipts, relays, mode: lane.mode, nativeRoutes: lane.nativeRoutes }); result.probeRequests = sent }
    const histogram = {}
    for (const row of [...result.windows.flatMap(window => window.routes ?? []), ...(result.probe ?? [])]) for (const [reason, count] of Object.entries(row.relayReasons)) histogram[reason] = (histogram[reason] ?? 0) + count
    result.relayReasonHistogram = histogram
    result.relayLogLines = relays.length
    result.liveState = { fenceFailures: parseNodeLog(nodeLog).fenceFailures.length,
      leaseExpiries: result.hostCounters.leaseExpiries ?? (leaseExpiries.length ? leaseExpiries.length : null),
      unsettledRelays: result.hostCounters.relays?.live_state_unsettled ?? histogram.live_state_unsettled ?? 0 }
    result.assessment = assessLane(result)
    await writeFile(path.join(directory, 'report.json'), JSON.stringify(result, null, 2) + '\n')
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  return result
}

try {
  for (const lane of lanes) {
    const result = await runLane(lane)
    report.lanes.push(result); await save()
    console.log(JSON.stringify({ lane: lane.name, status: result.assessment.status, failures: result.assessment.failures.length }))
  }
  report.flagOff = report.lanes.filter(lane => lane.nativeRoutes).flatMap(on => {
    const off = report.lanes.find(lane => !lane.nativeRoutes && lane.mode === on.mode)
    return off ? [compareFlagOff(on, off)] : []
  })
  const statuses = report.lanes.map(lane => lane.assessment.status)
  report.status = statuses.find(status => status.endsWith('FAIL')) ?? statuses.find(status => status.endsWith('PASS_PHASE1_ONLY')) ?? statuses[0]
} catch (error) {
  report.status = 'FAIL'; report.failure = String(error.stack || error.message)
} finally {
  report.finishedAt = new Date().toISOString()
  await save()
  if (report.status.endsWith('FAIL')) process.exitCode = 1
}
