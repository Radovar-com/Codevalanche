/** Focused live ownership proof. Not a 600s idle/chat acceptance measurement. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sampleResources, summarizeReceipts, summarizeResources } from '../astra126/measurement.mjs'
import { nativeIngressSample } from './ownership-contract.mjs'
import { browserHostBinary } from './native-census-contract.mjs'

assert.equal(process.platform, 'linux', 'resource evidence reads /proc; real Windows/macOS runs remain separate')
const output = path.resolve(process.argv[2] || 'test-results/astra131/ownership')
await mkdir(output, { recursive: true })
const binary = browserHostBinary()
const clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
const paths = ['/api/health', '/api/ai-usage', '/api/codevalanche/models', '/api/codevalanche/profile', '/api/codevalanche-desktop/visual-frame', '/api/codevalanche-desktop/release-history', '/api/codevalanche-desktop/feature-flags', '/api/codevalanche-desktop/third-party-notices', '/api/codevalanche/studio-ui-state']
const report = { revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), node: process.version,
  schema: 'astra131.ownership@1', acceptanceDuration: false, iterationsPerRoute: 10, paths, lanes: [],
  limitations: ['Focused real HTTP requests through the production Rust proxy to production Next, not idle/chat.', 'Legacy eager Node startup isolates API ownership from the demand scheduler; static startup is checked separately.', 'The native evidence host excludes the Tauri GUI and account authorities. Local-owner cookie verification and domain routes in Node are real.', 'CPU is sampled user+system; short-lived helpers between samples may be missed. RSS/PSS are sampled, not retained heap.'] }
for (const flag of ['0', '1']) {
  const directory = path.join(output, flag === '0' ? 'flag-off' : 'flag-on'); await mkdir(directory, { recursive: true })
  const profile = await mkdtemp(path.join(os.tmpdir(), 'astra131-ownership-'))
  const receiptFile = path.join(directory, 'http-receipts.jsonl'); await writeFile(receiptFile, '')
  const controlFile = path.join(profile, 'control.json'), stateFile = path.join(profile, 'state.json')
  const launch = randomBytes(32).toString('hex'), secret = randomBytes(32).toString('hex')
  const env = { ...process.env, NODE_ENV: 'production', CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie',
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, 'workspaces'), AI_USAGE_LEDGER_ROOT: path.join(profile, 'usage'),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, 'journal'), CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch,
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, 'audit'), MANAGED_ENGINE_DISABLE_SIDECAR: '1',
    CODEVALANCHE_DESKTOP_API_BACKEND: 'rust', CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS: flag,
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: path.resolve('desktop/native/rust/target/release/codevalanche-native-host'),
    CODEVALANCHE_CONTAINED_FS_PROBE_EXE: path.resolve('desktop/native/rust/target/release/codevalanche-contained-fs-probe'),
    ASTRA126_RECEIPTS: receiptFile,
  }
  for (const key of Object.keys(env)) if (/^(?:GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|DEEPSEEK_API_KEY|ZAI_API_KEY|CREATOR_.*)$/u.test(key)) delete env[key]
  env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --import=${pathToFileURL(path.resolve('scripts/astra126/http-observer.mjs')).href}`.trim()
  const host = spawn(binary, ['--legacy', '--node', process.execPath, '--server-root', path.resolve('.next/standalone'), '--control-file', controlFile, '--state-file', stateFile], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const redact = value => String(value).replaceAll(launch, '[redacted]').replaceAll(secret, '[redacted]').replaceAll(profile, '[profile]')
  let log = ''; for (const stream of [host.stdout, host.stderr]) stream.on('data', data => { log += redact(data) })
  try {
    let control
    const deadline = performance.now() + 65000
    while (performance.now() < deadline) {
      assert.equal(host.exitCode, null, `Native host exited: ${log}`)
      try { control = JSON.parse(await readFile(controlFile, 'utf8')); break } catch {}
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(control?.origin && control.nodePid > 0, `Native host did not become ready: ${log}`)
    const headers = { 'x-codevalanche-proxy-host-capability': control.hostCapability, 'sec-fetch-site': 'same-origin' }
    const warm = await fetch(control.origin + '/api/health', { headers }); assert.equal(warm.status, 200); await warm.arrayBuffer()
    const offset = (await readFile(receiptFile, 'utf8')).length
    const before = await sampleResources(control.nodePid, clockTicks)
    const ingressBefore = nativeIngressSample(await sampleResources(host.pid, clockTicks), host.pid)
    const startedAt = Date.now(), responses = []
    for (const route of paths) for (let i = 0; i < report.iterationsPerRoute; i++) {
      const start = performance.now(), response = await fetch(control.origin + route, { headers })
      const body = Buffer.from(await response.arrayBuffer())
      responses.push({ path: route, status: response.status, durationMs: performance.now() - start, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') })
    }
    const endedAt = Date.now(), after = await sampleResources(control.nodePid, clockTicks)
    const ingressAfter = nativeIngressSample(await sampleResources(host.pid, clockTicks), host.pid)
    const raw = (await readFile(receiptFile, 'utf8')).slice(offset).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const nodeHttp = summarizeReceipts(raw, { startedAt, endedAt: endedAt + 1 })
    const refusals = []
    for (const [method, route, metadata] of [
      ['GET', '/api/codevalanche/profile', {}],
      ['HEAD', '/api/codevalanche/profile', {}],
      ['POST', '/api/codevalanche-desktop/feature-flags', {}],
      ['GET', '/studio', { accept: 'text/html', 'sec-fetch-dest': 'document' }],
      ['POST', '/studio', { accept: 'text/html' }],
      ['GET', '/studio', { accept: 'text/html,application/json' }],
      ['GET', '/studio', { accept: 'text/html', 'sec-fetch-dest': 'image' }],
    ]) {
      const response = await fetch(control.origin + route, { method, headers: { ...headers, ...metadata, 'sec-fetch-site': 'cross-site', 'x-request-id': 'parity-131' } })
      const selected = Object.fromEntries(['content-type', 'content-security-policy', 'cache-control', 'x-content-type-options', 'x-request-id', 'location', 'www-authenticate'].map(name => [name, response.headers.get(name)?.replace(/'nonce-[A-Za-z0-9+/=]+'/gu, "'nonce-[random]'") ?? null]))
      refusals.push({ method, route, metadata, status: response.status, headers: selected, body: await response.text() })
    }
    const lane = { flag, startedAt, endedAt, actualDurationMs: endedAt - startedAt, responses, nodeHttp, refusals,
      resources: summarizeResources([before, after]), resourceWindowMs: after.at - before.at, samples: [before, after], nativeIngress: { before: ingressBefore, after: ingressAfter },
      migratedRequestsAtNode: nodeHttp.paths.filter(row => paths.includes(row.path)).reduce((sum, row) => sum + row.count, 0) }
    report.lanes.push(lane)
    await writeFile(path.join(directory, 'report.json'), JSON.stringify(lane, null, 2) + '\n')
    console.log(JSON.stringify({ flag, sent: responses.length, migratedRequestsAtNode: lane.migratedRequestsAtNode }))
  } finally {
    const exited = new Promise(resolve => { if (host.exitCode !== null) resolve(); else host.once('exit', resolve) })
    host.stdin.end('stop\n'); const timeout = setTimeout(() => host.kill('SIGKILL'), 10000)
    await exited; clearTimeout(timeout)
    await writeFile(path.join(directory, 'host.log'), log)
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
report.refusalHttpParity = JSON.stringify(report.lanes[0].refusals) === JSON.stringify(report.lanes[1].refusals)
report.nativeDispatchVerified = report.lanes.find(row => row.flag === '1').migratedRequestsAtNode === 0
report.status = report.nativeDispatchVerified ? 'PASS_FOCUSED_OWNERSHIP_ONLY' : 'INCOMPLETE_NATIVE_DISPATCH'
await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, null, 2) + '\n')
assert.equal(report.refusalHttpParity, true, 'Native refusal HTTP envelopes differ from the current production Next proxy.')
assert.equal(report.nativeDispatchVerified, true, 'Migrated requests still reached Node; native session/domain dispatch is not implemented. This is not an idle/chat acceptance pass.')
