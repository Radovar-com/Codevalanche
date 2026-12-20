import { randomBytes, createHmac } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { chromium } from '@playwright/test'
import { inspector } from './measure.mjs'

export async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

export async function startSession(output) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'astra58-')), port = await freePort(), inspectPort = await freePort()
  const secret = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex')
  const env = { ...process.env, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port),
    CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie', CODEVALANCHE_SESSION_SECRET: secret,
    CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: token, CODEVALANCHE_DESKTOP_ADMISSION_SECRET: randomBytes(32).toString('hex'),
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, 'profile'), CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(root, 'settings.json'),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(root, 'registry'), CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(root, 'events'),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(root, 'audit'), CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, 'usage.json'),
    AI_USAGE_LEDGER_ROOT: path.join(root, 'usage'), MANAGED_ENGINE_DISABLE_SIDECAR: '1',
    CODEVALANCHE_CONTAINED_FS_PROBE_EXE: path.resolve('desktop/native/rust/target/release/codevalanche-contained-fs-probe'),
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: path.resolve('desktop/native/rust/target/release/codevalanche-native-host'),
  }
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY', 'ZAI_API_KEY']) delete env[name]
  delete env.CODEVALANCHE_ALLOW_LOCAL_DEV
  for (const key of Object.keys(env)) if (key.startsWith('CREATOR_')) delete env[key]
  await mkdir(output, { recursive: true })
  const log = createWriteStream(path.join(output, 'server.log'))
  const server = spawn(process.execPath, [`--inspect=127.0.0.1:${inspectPort}`, path.resolve('.next/standalone/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  server.stdout.pipe(log); server.stderr.pipe(log)
  const baseURL = `http://127.0.0.1:${port}`
  let browserServer, browser, node
  const close = async () => {
    await browser?.close().catch(() => {})
    await browserServer?.close().catch(() => {})
    node?.close()
    try { process.kill(-server.pid, 'SIGTERM') } catch {}
    await new Promise(resolve => server.exitCode !== null ? resolve() : server.once('exit', resolve))
    log.end()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  try {
    for (let n = 0; ; n++) {
      if (server.exitCode !== null) throw new Error(`Production server exited ${server.exitCode}`)
      if (await fetch(`${baseURL}/api/health`).then(r => r.ok, () => false)) break
      if (n >= 120) throw new Error('Production server did not become healthy')
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    node = await inspector(inspectPort)
    browserServer = await chromium.launchServer({ headless: true, args: ['--js-flags=--expose-gc'] })
    browser = await chromium.connect(browserServer.wsEndpoint())
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, extraHTTPHeaders: { 'x-codevalanche-desktop-launch-token': token } })
    const claims = { tenantId: 'local-dev', userId: 'local-user', groups: ['owner'], provider: 'codevalanche-desktop', source: 'local-dev', expiresAt: new Date(Date.now() + 86400000 * 2).toISOString() }
    const payload = Buffer.from(JSON.stringify({ claims, jti: 'astra58', issuedAtMs: Date.now() })).toString('base64url')
    await context.addCookies([{ name: 'codevalanche_session', value: `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`, url: baseURL, httpOnly: true, sameSite: 'Lax' }])
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    await page.clock.install({time:new Date()})
    const cdp = await context.newCDPSession(page)
    const api = async (endpoint, data) => {
      const response = await context.request.post(`${baseURL}${endpoint}`, { data, headers: { origin: baseURL, 'sec-fetch-site': 'same-origin' } })
      if (!response.ok()) throw new Error(`${endpoint}: ${response.status()} ${await response.text()}`)
      return response.json()
    }
    const project = path.join(root, 'fixture')
    await mkdir(project)
    for (let n = 0; n < 12; n++) await writeFile(path.join(project, `sample-${n}.ts`), `export const sample = ${n}\n`.repeat(100))
    execFileSync('git', ['init', '-q', project]); execFileSync('git', ['-C', project, 'add', '.'])
    execFileSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--no-gpg-sign'])
    await writeFile(path.join(project, 'sample-0.ts'), 'export const changed = true\n')
    const { workspace } = await api('/api/codevalanche/workspaces', { name: 'ASTRA58 fixture', rootDir: project, templateId: 'general_code_project', brief: 'Deterministic endurance fixture', fidelityMode: 'close' })
    const conversations = []
    for (let n = 0; n < 4; n++) conversations.push((await api(`/api/codevalanche/workspaces/${workspace.id}/conversations`, { title: `Endurance ${n}`, modelId: 'codex:gpt-5.6-sol' })).conversation)
    return { root, project, workspace, conversations, page, context, cdp, node, api, baseURL, serverPid: server.pid, browserPid: browserServer.process().pid, close }
  } catch (error) { await close(); throw error }
}
