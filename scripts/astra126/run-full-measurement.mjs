/** Production Next + native helper, real 600 s idle and 600 s deterministic UI chat.
 * node --experimental-strip-types scripts/astra126/run-measurement.mjs <output-directory>
 * ASTRA126_IDLE_MS / ASTRA126_CHAT_MS permit short smoke runs, labelled non-acceptance.
 */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto, { createHmac, randomBytes, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { createApiRequestCensus } from '../measure-api-requests.mjs'
import { findStandaloneRoot } from '../measure-resources.mjs'
import { installDesktopFixture } from '../astra-58/bridges.mjs'
import { createDefaultCodevalancheDesktopSettings } from '../../lib/desktop/codevalancheDesktopSettings.ts'
import { prepareMeasurementClaude } from './full-chat/setup.mjs'
import { startMeasurementShell } from './full-chat/shell.mjs'
import { ensureMeasurementCustodyProbe } from './full-chat/custody-build.mjs'
import { assertCompletedChat, serverErrorRecords } from './full-chat/completion.mjs'
import { sampleResources, summarizeReceipts, summarizeResources } from './measurement.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
const outputDir = path.resolve(process.argv[2] || 'test-results/astra126-measurement')
const serverRoot = path.resolve(process.env.MEASURE_SERVER_ROOT || findStandaloneRoot())
const idleMs = Number(process.env.ASTRA126_IDLE_MS || 600000), chatMs = Number(process.env.ASTRA126_CHAT_MS || 600000)
const messageIntervalMs = Number(process.env.ASTRA126_MESSAGE_INTERVAL_MS || 30000)
const backend = process.env.CODEVALANCHE_DESKTOP_API_BACKEND || 'node'
const clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
assert.equal(process.platform, 'linux', 'resource sampling reads /proc; Windows/macOS require native runs')
assert.ok(existsSync(path.join(serverRoot, 'server.js')), 'build standalone first')
assert.ok(['node', 'rust'].includes(backend))
assert.ok([idleMs, chatMs, messageIntervalMs].every(value => Number.isFinite(value) && value > 0))
await mkdir(outputDir, { recursive: true })
const receiptFile = path.join(outputDir, 'http-receipts.jsonl'), samplesFile = path.join(outputDir, 'resource-samples.jsonl')
await writeFile(receiptFile, ''); await writeFile(samplesFile, '')
const profile = await mkdtemp(path.join(os.tmpdir(), 'astra126-measure-'))
const nativeHost = path.resolve(process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH || 'desktop/native/rust/target/release/codevalanche-native-host')
const fsProbe = path.resolve(process.env.CODEVALANCHE_CONTAINED_FS_PROBE_EXE || 'desktop/native/rust/target/release/codevalanche-contained-fs-probe')
assert.ok(existsSync(nativeHost), 'native host missing')
assert.ok(existsSync(fsProbe), 'contained filesystem probe missing')
const custodyExecutable = ensureMeasurementCustodyProbe()
const fakeClaudeEnv = await prepareMeasurementClaude(profile)
const fixtureSettings = createDefaultCodevalancheDesktopSettings()
fixtureSettings.providers = fixtureSettings.providers.map(provider => ({ ...provider, enabled: provider.providerId === 'anthropic-cli', ...(provider.activation ? { activation: provider.providerId === 'anthropic-cli' ? 'enabled' : 'disabled' } : {}) }))
fixtureSettings.defaultProviderId = 'anthropic-cli'
fixtureSettings.defaultModelId = 'claude:claude-sonnet-5'
await writeFile(path.join(profile, 'settings.json'), JSON.stringify(fixtureSettings))
const commonEnv = { ...process.env, ...fakeClaudeEnv, CODEVALANCHE_DESKTOP_API_BACKEND: backend,
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, 'workspaces'),
  CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, 'journal'), AI_USAGE_LEDGER_ROOT: path.join(profile, 'usage'),
  CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: nativeHost, CODEVALANCHE_CONTAINED_FS_PROBE_EXE: fsProbe,
  CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, 'audit'), MANAGED_ENGINE_DISABLE_SIDECAR: '1',
}
for (const key of Object.keys(commonEnv)) if (/^(?:GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|DEEPSEEK_API_KEY|ZAI_API_KEY|CREATOR_.*)$/u.test(key)) delete commonEnv[key]
delete commonEnv.CODEVALANCHE_ALLOW_LOCAL_DEV
const seedFile = path.join(profile, 'seed.json')
const seedProcess = spawn(process.execPath, ['--experimental-strip-types', 'scripts/measure-resources-seed.mjs', seedFile, '20'], { env: { ...commonEnv, NODE_ENV: 'test' }, stdio: 'inherit' })
assert.equal(await new Promise(resolve => seedProcess.once('exit', resolve)), 0, 'seeding failed')
const seed = JSON.parse(await readFile(seedFile, 'utf8'))
const secret = randomBytes(32).toString('hex'), launch = randomBytes(32).toString('hex'), admission = randomBytes(32).toString('hex')
const capability = randomBytes(32).toString('hex'), generation = crypto.randomUUID()
const shell = await startMeasurementShell({ capability, generation, profile, allowedExecutable: fakeClaudeEnv.CODEVALANCHE_CLAUDE_CLI_PATH, custodyExecutable })
const listener = net.createServer()
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
const port = listener.address().port, origin = `http://127.0.0.1:${port}`
await new Promise(resolve => listener.close(resolve))
const env = { ...commonEnv, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port), NEXT_TELEMETRY_DISABLED: '1',
  CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie', CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch, CODEVALANCHE_DESKTOP_ADMISSION_SECRET: admission,
  ASTRA126_RECEIPTS: receiptFile,
}
const server = spawn(process.execPath, ['--import', pathToFileURL(path.resolve('scripts/astra126/http-observer.mjs')).href, path.join(serverRoot, 'server.js')], { cwd: serverRoot, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
const redact = text => String(text).replaceAll(secret, '[redacted]').replaceAll(launch, '[redacted]').replaceAll(admission, '[redacted]').replaceAll(capability, '[redacted]').replaceAll(profile, '[profile]')
let log = '', browser, census, page, stop = false, sampler
const pendingLogWrites = new Set()
const flushServerLog = async () => { while (pendingLogWrites.size) await Promise.all([...pendingLogWrites]) }
const samples = [], phases = []
const hashFile = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const hashTree = async directory => {
  const hash = createHash('sha256')
  const walk = async (folder, prefix = '') => { for (const name of (await readdir(folder)).sort()) { const relative = prefix + name; const target = path.join(folder, name); const { lstat } = await import('node:fs/promises'); const stat = await lstat(target); if (stat.isDirectory()) await walk(target, relative + '/'); else if (stat.isFile()) hash.update(relative + '\0').update(await readFile(target)) } }
  await walk(directory); return hash.digest('hex')
}
const harnessFiles = ['measurement.mjs', 'http-observer.mjs', 'run-full-measurement.mjs', 'full-chat/shell.mjs', 'full-chat/fake-claude.mjs', 'full-chat/setup.mjs', 'full-chat/custody-build.mjs', 'full-chat/completion.mjs', 'full-chat/custody-probe/src/main.rs']
const harnessDigests = {}
for (const file of harnessFiles) harnessDigests[file] = await hashFile(path.resolve('scripts/astra126', file))
const report = { schema: 'astra126.measurement@1', status: 'RUNNING', revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  serverRevision: process.env.ASTRA126_SERVER_REVISION || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  harnessRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), harnessDigests,
  artifacts: { serverJsSha256: await hashFile(path.join(serverRoot, 'server.js')), serverBundleSha256: await hashTree(path.join(serverRoot, '.next/server')), buildId: (await readFile(path.join(serverRoot, '.next/BUILD_ID'), 'utf8')).trim(), nativeHostSha256: await hashFile(nativeHost), fsProbeSha256: await hashFile(fsProbe), custodyProbeSha256: await hashFile(custodyExecutable) },
  fixture: { conversations: 20, model: 'claude:claude-sonnet-5', providers: ['anthropic-cli'], modelTransport: 'real server orchestrator + deterministic Claude stdio fixture + signed shell fixture' },
  backend, node: process.version, platform: process.platform, mode: 'next-standalone-production/chromium-desktop-bridge', startedAt: new Date().toISOString(),
  requestedIdleMs: idleMs, requestedChatMs: chatMs, acceptanceDuration: idleMs === 600000 && chatMs === 600000,
  messageIntervalMs, resourceSampleIntervalMs: 1000, phases, errors: [], actions: [],
  limitations: ['The signed shell fixture runs outside the measured Node process tree; fixture broker/CLI CPU is excluded. Its durable custody uses the existing Rust CustodyStore, and live children cannot produce closure proof.','Chromium replaces Tauri WebView; Windows and macOS real: NERULAT.', 'The Claude CLI and signed shell callback transport are measurement fixtures; every browser API including /agent/runs is real. The shell can spawn only the fake CLI under the disposable profile.', 'CPU is user+system observed in /proc; helper CPU that finishes between samples or after its last sample is not captured. RSS/PSS are sampled totals per role.', 'HTTP Node ingress remains Node even if the domain handler delegates to Rust; zero browser requests is not proof of migration.', 'Original route journal filters fast requests after 15 seconds; complete HTTP receipts come from the passive measurement-only Node preload.'],
}
for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { const value = redact(chunk); log = (log + value).slice(-20000); const write = appendFile(path.join(outputDir, 'server.log'), value).catch(error => report.errors.push('server log write: ' + error.message)); pendingLogWrites.add(write); void write.finally(() => pendingLogWrites.delete(write)) })
const save = () => writeFile(path.join(outputDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
try {
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(origin + '/api/codevalanche/auth/session', { headers: { 'x-codevalanche-desktop-launch-token': launch }, signal: AbortSignal.timeout(3000) })).status < 500) break } catch {}
    if (attempt >= 240 || server.exitCode !== null) throw Error('server did not start: ' + log)
    await wait(250)
  }
  const browserExecutable = process.env.ASTRA126_CHROMIUM || (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium')
  browser = await chromium.launch({ executablePath: browserExecutable, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] })
  report.browser = { executable: browserExecutable, version: browser.version() }
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, extraHTTPHeaders: { 'x-codevalanche-desktop-launch-token': launch } })
  const claims = { tenantId: 'local-dev', userId: 'local-user', groups: ['owner'], provider: 'local', source: 'local-dev', expiresAt: new Date(Date.now() + 86400000).toISOString() }
  const payload = Buffer.from(JSON.stringify({ claims, jti: randomBytes(16).toString('hex'), issuedAtMs: Date.now() })).toString('base64url')
  await context.addCookies([{ name: 'codevalanche_session', value: payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url'), url: origin, httpOnly: true, sameSite: 'Lax' }])
  await context.addInitScript(installDesktopFixture)
  census = createApiRequestCensus(context, { origin })
  page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('response', response => { if (['/api/codevalanche-desktop/models', '/api/codevalanche-desktop/permissions'].includes(new URL(response.url()).pathname)) void response.json().then(value => writeFile(path.join(outputDir, new URL(response.url()).pathname.endsWith('/permissions') ? 'permissions-response.json' : 'catalog-response.json'), JSON.stringify(value, null, 2))) })
  page.on('pageerror', error => report.errors.push(redact(error.message).slice(0, 500)))
  const bootstrap = async body => {
    const response = await fetch(origin + '/api/codevalanche-desktop/backend-lifecycle/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'x-codevalanche-desktop-launch-token': launch, 'x-codevalanche-desktop-admission': admission }, body: JSON.stringify(body) })
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value
  }
  const challenge = await bootstrap({ action: 'challenge' })
  await bootstrap({ action: 'install', protocolVersion: 1, instanceId: challenge.instanceId, callbackOrigin: shell.origin, sidecarGeneration: generation, generationOrdinal: 1, capability })
  const fake = { stats: () => shell.stats() }
  report.simulatedPaths = []
  const project = seed.projects[0]
  assert.equal((await page.goto(`${origin}/studio?workspaceId=${project.id}&conversationId=${project.conversationIds[0]}`, { waitUntil: 'load' }))?.status(), 200)
  const composer = page.locator('#codevalanche-agent-composer textarea')
  await composer.waitFor({ state: 'visible', timeout: 120000 })
  await page.bringToFront()
  await page.getByRole('button', { name: /AI model:/u }).click()
  await writeFile(path.join(outputDir, 'model-options.json'), JSON.stringify(await page.getByRole('menuitemradio').allTextContents(), null, 2))
  await page.screenshot({ path: path.join(outputDir, 'model-picker.png') })
  const modelOption = page.getByRole('menuitemradio', { name: /Sonnet|Measurement Claude/u }).first()
  await modelOption.waitFor({ timeout: 30000 })
  await modelOption.click()
  await wait(5000)
  sampler = (async () => {
    let next = Date.now()
    while (!stop) { const value = await sampleResources(server.pid, clockTicks); samples.push(value); await appendFile(samplesFile, JSON.stringify(value) + '\n'); next += 1000; await wait(next - Date.now()) }
  })()
  const phase = async (name, durationMs, drive) => {
    const startedAt = Date.now()
    census.beginPhase(name)
    const entry = { name, startedAt, endedAt: null, requestedDurationMs: durationMs }
    phases.push(entry); await save()
    await drive(startedAt + durationMs)
    await wait(startedAt + durationMs - Date.now())
    entry.endedAt = Date.now(); entry.actualDurationMs = entry.endedAt - startedAt
    entry.resources = summarizeResources(samples.filter(row => row.at >= startedAt && row.at <= entry.endedAt))
    entry.nodeHttp = summarizeReceipts((await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), entry)
    report.requestCensus = census.snapshot(); report.fake = fake.stats(); await save()
    console.log(JSON.stringify({ phase: name, actualDurationMs: entry.actualDurationMs, nodeRequests: entry.nodeHttp.totalNodeRequests, fake: report.fake }))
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
      report.actions.push({ message: n, startedAt, visibleAnswerAt: Date.now() })
      await save()
      next += messageIntervalMs
    }
  })
  report.fake = fake.stats()
  assert.equal(report.actions.length, Math.ceil(chatMs / messageIntervalMs))
  assert.ok(report.fake.spawned > 0, 'server never spawned its model process')
  const expected = Math.ceil(chatMs / messageIntervalMs)
  report.settlementBeforeVerification = fake.stats()
  assert.equal(report.settlementBeforeVerification.settled, expected, 'ordinary chat did not settle before verification')
  assert.equal(report.settlementBeforeVerification.released, expected)
  assert.equal(report.settlementBeforeVerification.refused, 0)
  census.beginPhase('verification')
  const chatWindow = phases.find(value => value.name === 'chat')
  const allReceipts = (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const runIds = [...new Set(allReceipts.filter(row => row.event === 'start' && row.startedAt >= chatWindow.startedAt && row.startedAt < chatWindow.endedAt).flatMap(row => /\/agent\/runs\/([^/]+)\/input$/u.exec(row.path)?.[1] ?? []))]
  const runs = []
  for (const runId of runIds) { const response = await context.request.get(origin + '/api/codevalanche-desktop/agent/runs/' + runId); assert.equal(response.status(), 200); runs.push(await response.json()) }
  const transcriptResponse = await context.request.get(`${origin}/api/codevalanche/workspaces/${project.id}/conversation?conversationId=${project.conversationIds[0]}&slice=1&limit=1000`)
  assert.equal(transcriptResponse.status(), 200)
  const transcript = await transcriptResponse.json()
  assert.equal(transcript.ok, true)
  assert.equal(transcript.page.olderRemaining, 0, 'verification must read every persisted entry')
  await flushServerLog()
  report.serverErrors = serverErrorRecords(await readFile(path.join(outputDir, 'server.log'), 'utf8'))
  report.verification = assertCompletedChat({ expected, runIds, runs, entries: transcript.slice.conversationReport.entries, stats: report.settlementBeforeVerification, serverErrors: report.serverErrors, receipts: (await readFile(receiptFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), measuredStartAt: phases[0].startedAt })
  await writeFile(path.join(outputDir, 'chat-verification.json'), JSON.stringify({ verification: report.verification, runs: runs.map(value => ({ runId: value.runId, status: value.state.status, finishedAt: value.state.finishedAt })), persistedEntries: transcript.slice.conversationReport.entries.filter(value => value.id.startsWith('message:desktop-run-assistant:') || value.kind === 'user').map(({ id, relatedId, body, status, hasRuntimeGeneratedNormalSuccessReceipt }) => ({ id, relatedId, body, status, hasRuntimeGeneratedNormalSuccessReceipt })) }, null, 2) + '\n')
  report.status = report.errors.length ? 'COMPLETED_WITH_BROWSER_ERRORS' : 'PASS'
} catch (error) {
  await page?.screenshot({ path: path.join(outputDir, 'failure.png') }).catch(() => {})
  if (page) await writeFile(path.join(outputDir, 'failure-body.txt'), (await page.locator('body').innerText()).slice(0, 30000)).catch(() => {})
  report.status = 'FAIL'; report.failure = redact(error.stack || error.message); process.exitCode = 1
  console.error(report.failure)
} finally {
  stop = true; await sampler?.catch(error => report.errors.push(redact(error.message)))
  report.requestCensus = census?.finish(); report.finishedAt = new Date().toISOString()
  await writeFile(path.join(outputDir, 'request-census.json'), JSON.stringify(report.requestCensus || null, null, 2) + '\n')
  await browser?.close().catch(() => {})
  try { process.kill(-server.pid, 'SIGTERM') } catch {}
  await new Promise(resolve => { if (server.exitCode !== null) return resolve(); server.once('exit', resolve); setTimeout(() => { try { process.kill(-server.pid, 'SIGKILL') } catch {}; resolve() }, 5000).unref() })
  await shell.close()
  await flushServerLog()
  report.serverErrorsAfterShutdown = serverErrorRecords(await readFile(path.join(outputDir, 'server.log'), 'utf8').catch(() => ''))
  if ((report.serverErrorsAfterShutdown.length || report.errors.length) && report.status !== 'FAIL') { report.status = 'FAIL'; report.failure = 'server errors appeared before shutdown completed'; process.exitCode = 1 }
  await save()
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
