import type { InstalledApp } from '../../lib/installed-app.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../../components/ui/test-ids.ts'
import { assertOwnedPulse, TEST_MODE_CAPABILITY } from '../../lib/installed-guard.mjs'
import { resolveRunTestProfile } from '../../lib/playlist.mjs'
import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

export type CredentialKind = 'account' | 'claude-key'
export type ClaudeKeyMetadata = { connectionId: string; configurationRevision: number; credentialId: string; credentialVersion: string; saved: boolean }
const receiptSchema = 'creator-playlist-credential-ready@1'
const privateFailure = () => new Error('Operația privată a credentialelor dedicate nu a fost confirmată; valorile nu sunt incluse în dovezi.')
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const keySelector = '[data-testid="ai-connection-wizard"][data-step="connect"] form input[type="password"]'
const dedicatedLabel = 'PLAYLIST dedicated Anthropic API'

/** Only the fixed, physical test profile may contain credential fixtures. */
async function credentialPath(profileRoot: string, name: string): Promise<string> {
  if (!['account.ready.json', 'claude-key.ready.json', 'anthropic.dpapi', 'account-mode.json'].includes(name)) throw privateFailure()
  const expected = path.resolve(resolveRunTestProfile())
  if (path.resolve(profileRoot).toLowerCase() !== expected.toLowerCase()) throw privateFailure()
  const physicalRoot = await realpath(profileRoot)
  if (physicalRoot.toLowerCase() !== expected.toLowerCase()) throw privateFailure()
  const directory = path.join(profileRoot, 'control', 'credentials')
  for (const current of [profileRoot, path.join(profileRoot, 'control'), directory, path.join(directory, name)]) {
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink() || info.isFile() && info.nlink !== 1) throw privateFailure()
      if ((await realpath(current)).toLowerCase() !== path.resolve(current).toLowerCase()) throw privateFailure()
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw privateFailure() }
  }
  return path.join(directory, name)
}

/** Missing setup alone skips a test. A malformed or redirected receipt is an error. */
export async function credentialReady(profileRoot: string, kind: CredentialKind): Promise<boolean> {
  let serialized: string
  try {
    serialized = await readFile(await credentialPath(profileRoot, `${kind}.ready.json`), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw privateFailure()
  }
  try {
    const receipt = JSON.parse(serialized)
    if (receipt.schema !== receiptSchema || receipt.kind !== kind || receipt.profile !== path.basename(profileRoot)
      || receipt.ready !== true || receipt.dedicated !== true || !Number.isFinite(Date.parse(receipt.createdAt))) throw privateFailure()
    if (kind === 'claude-key') {
      const blob = await readFile(await credentialPath(profileRoot, 'anthropic.dpapi'), 'utf8')
      if (!/^[A-Za-z0-9+/]{80,65536}={0,2}$/u.test(blob)) throw privateFailure()
    }
    return true
  } catch (error) {
    throw privateFailure()
  }
}

export async function manualAccountMode(profileRoot: string): Promise<{ current: boolean } | null> {
  let value
  try { value = JSON.parse(await readFile(await credentialPath(profileRoot, 'account-mode.json'), 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw privateFailure() }
  if (value.schema !== 'playlist.account-test-mode.v1' || value.profile !== path.basename(profileRoot) || value.mode !== 'manual' || value.method !== 'google') throw privateFailure()
  const installed = JSON.parse(await readFile(path.join(profileRoot, 'control/test-install.json'), 'utf8'))
  return { current: value.nativeVerification?.nativeAuthenticated === true && value.nativeVerification?.exeSha256 === installed.sha256 }
}

async function markReady(app: InstalledApp, kind: CredentialKind): Promise<void> {
  await app.pulse()
  const destination = await credentialPath(app.profileRoot, `${kind}.ready.json`)
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
  await credentialPath(app.profileRoot, `${kind}.ready.json`)
  const temporary = destination + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, JSON.stringify({ schema: receiptSchema, kind, profile: app.profileName, dedicated: true,
    ready: true, pid: app.pid, runId: app.runId, createdAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 })
  await rename(temporary, destination)
}

export async function markAccountReady(app: InstalledApp): Promise<void> {
  if ((await app.pulse()).loggedIn !== true) throw privateFailure()
  await markReady(app, 'account')
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try {
      const state = JSON.parse(await readFile(path.join(app.profileRoot, 'control/auth-browser-status.json'), 'utf8'))
      if (state.pid === app.pid && state.runId === app.runId && state.sessionSaved === true) return
    } catch { /* Only the owned browser's acknowledgement is accepted. */ }
    await pause(100)
  }
  throw privateFailure()
}

async function enterGuest(app: InstalledApp): Promise<void> {
  await app.pulse()
  const guest = app.page.getByTestId(ids.guest)
  await guest.or(app.page.getByTestId(ids.sidebar)).first().waitFor({ state: 'visible', timeout: 30_000 })
  if (await guest.isVisible()) await guest.click()
  await app.page.getByTestId(ids.sidebar).waitFor({ state: 'visible', timeout: 30_000 })
  const resume = app.page.getByTestId('codevalanche-onboarding-resume-later')
  if (await resume.isVisible()) await resume.click()
}

/** Real Sign in UI; native auth opens only the separate, unrecorded dedicated browser profile. */
export async function signInDedicatedAccount(app: InstalledApp): Promise<void> {
  await app.withPrivateInput(async () => {
    await enterGuest(app)
    if ((await app.pulse()).loggedIn === true) return
    await app.page.getByTestId('codevalanche-sidebar-account-trigger').or(app.page.getByRole('button', { name: /^(?:Guest|Invitat)$/u })).first().click() // compact rail since 1.1.72.18: no name span; 1.1.72.20 has no trigger id yet
    await app.page.getByRole('menuitem', { name: /^(?:Sign in|Autentifică-te)$/iu }).click()
    const deadline = Date.now() + (process.env.PLAYLIST_AUTH_INTERACTIVE === '1' ? 10 * 60_000 : 60_000)
    while (Date.now() < deadline && app.isRunning()) {
      const keep = app.page.getByTestId('guest-adoption-keep')
      if (await keep.isVisible()) {
        await keep.click()
        await keep.waitFor({ state: 'hidden' })
      }
      if ((await app.pulse()).loggedIn === true) {
        // Do not let a delayed Guest-adoption prompt obscure the test's next UI action.
        if (await keep.isVisible()) {
          await keep.click()
          await keep.waitFor({ state: 'hidden' })
        }
        await markAccountReady(app)
        return
      }
      await pause(250)
    }
    throw privateFailure()
  })
}

/** This is the Anthropic API offer, never a personal Claude subscription. */
export async function openClaudeKeyForm(app: InstalledApp): Promise<void> {
  await enterGuest(app)
  const settings = app.page.locator('.codevalanche-desktop-settings-panel')
  if (!await settings.isVisible()) {
    await app.page.getByTestId(ids.settingsOpen).or(app.page.getByTestId(ids.sidebar)
      .getByRole('button', { name: /^(?:Settings|Setări)$/u, exact: true })).first().click()
  }
  await app.page.getByTestId(ids.settingsTab('providers')).or(app.page.locator('#codevalanche-settings-tab-providers')).first().click()
  await app.page.getByTestId('settings-ai-add').click()
  await app.page.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: /^Claude \(/u }).click()
  const wizard = app.page.getByTestId('ai-connection-wizard')
  // An additional key is allowed by the shipped offer. The baseline must never be overwritten.
  const another = wizard.getByRole('button', { name: /^(?:Add another account or key|Adaugă alt cont sau altă cheie)$/iu })
  if (await another.isVisible()) await another.click()
  await app.page.locator(keySelector).waitFor({ state: 'visible' })
  if (await app.page.locator(keySelector).count() !== 1) throw privateFailure()
  await wizard.locator('form input:not([type="password"])').fill(dedicatedLabel)
}

/** Projects only public saved-key metadata inside Studio; no labels, account names, key values or HTTP payloads leave the page. */
export async function claudeKeyMetadata(app: InstalledApp, expectedConnectionId?: string): Promise<ClaudeKeyMetadata | null> {
  await app.pulse()
  try {
    return await app.page.evaluate(async ({ label, connectionId }) => {
      const result = await fetch('/api/codevalanche-desktop/models?view=connections', { credentials: 'same-origin', cache: 'no-store' })
      if (!result.ok) throw new Error('credential_metadata_unavailable')
      const data = await result.json()
      const inventory = data?.configuredConnectionInventory
      if (inventory?.schemaVersion !== 1 || inventory.sources?.apiKeys !== 'current' || !Array.isArray(inventory.entries)) throw new Error('credential_metadata_unavailable')
      const matches = inventory.entries.filter((entry: any) => entry.kind === 'api_key' && entry.driverId === 'anthropic'
        && entry.method === 'api_key' && (connectionId ? entry.connectionId === connectionId : entry.label === label))
      if (!matches.length) return null
      if (matches.length !== 1) throw new Error('credential_metadata_ambiguous')
      const entry = matches[0], vector = entry.stateVector, reference = vector?.credentialRef
      const opaque = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value)
      if (typeof entry.connectionId !== 'string' || !/^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(entry.connectionId)
        || !Number.isSafeInteger(entry.configurationRevision) || entry.configurationRevision < 0
        || vector?.connectionId !== entry.connectionId || vector.providerId !== 'anthropic' || vector.configRevision !== entry.configurationRevision
        || !opaque(reference?.credentialId) || !opaque(reference?.version)) throw new Error('credential_metadata_invalid')
      return { connectionId: entry.connectionId, configurationRevision: entry.configurationRevision,
        credentialId: reference.credentialId, credentialVersion: reference.version,
        saved: vector.configuration?.state === 'saved' && vector.credential?.saved?.state === 'saved'
          && vector.freshness === 'current' && vector.credential.saved.freshness === 'current' }
    }, { label: dedicatedLabel, connectionId: expectedConnectionId ?? null })
  } catch { throw privateFailure() }
}

export async function saveClaudeKeyForm(app: InstalledApp): Promise<ClaudeKeyMetadata> {
  if (!app.privateInputActive) throw privateFailure()
  // AiConnectionConnectFields clears its uncontrolled secret synchronously on submit.
  await app.page.locator('[data-testid="ai-connection-wizard"][data-step="connect"] form button[type="submit"]').click()
  await app.page.locator('[data-testid="ai-connection-wizard"][data-step="verify"]').waitFor({ state: 'visible', timeout: 30_000 })
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const metadata = await claudeKeyMetadata(app)
    if (metadata?.saved) return metadata
    await pause(250)
  }
  throw privateFailure()
}

export async function markClaudeKeyReady(app: InstalledApp): Promise<void> {
  if (!(await claudeKeyMetadata(app))?.saved) throw privateFailure()
  const blob = await readFile(await credentialPath(app.profileRoot, 'anthropic.dpapi'), 'utf8')
  if (!/^[A-Za-z0-9+/]{80,65536}={0,2}$/u.test(blob)) throw privateFailure()
  await markReady(app, 'claude-key')
}

/** Fixed code only in argv. Secret input/output are private pipes, never an env variable or plaintext file. */
const dpapiScripts = {
  protect: '$ErrorActionPreference="Stop";try{Add-Type -AssemblyName System.Security;$v=[Console]::In.ReadToEnd();$b=[Text.Encoding]::UTF8.GetBytes($v);$o=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Array]::Clear($b,0,$b.Length);[Console]::Out.Write([Convert]::ToBase64String($o))}catch{exit 1}',
  unprotect: '$ErrorActionPreference="Stop";try{Add-Type -AssemblyName System.Security;$v=[Console]::In.ReadToEnd();$b=[Convert]::FromBase64String($v);$o=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Text.Encoding]::UTF8.GetString($o));[Array]::Clear($o,0,$o.Length)}catch{exit 1}',
} as const
async function dpapi(action: keyof typeof dpapiScripts, input: string): Promise<string> {
  if (process.platform !== 'win32') throw privateFailure()
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(dpapiScripts[action], 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []; let size = 0; let failed = false
    const timer = setTimeout(() => { failed = true; child.kill() }, 15_000)
    child.on('error', () => { failed = true })
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 65536) { failed = true; child.kill() } else chunks.push(chunk) })
    child.stdin.on('error', () => { failed = true })
    child.once('close', code => {
      clearTimeout(timer)
      const output = Buffer.concat(chunks)
      if (failed || code !== 0 || !output.length) { output.fill(0); for (const chunk of chunks) chunk.fill(0); reject(privateFailure()); return }
      const value = output.toString('utf8'); output.fill(0); for (const chunk of chunks) chunk.fill(0)
      resolve(value)
    })
    child.stdin.end(input, 'utf8')
  })
}

/** Raw CDP never passes credential bytes through Playwright's instrumented API. */
async function rawTarget(app: InstalledApp): Promise<{ send: (method: string, params?: Record<string, unknown>) => Promise<any>; close: () => void }> {
  try {
    await credentialPath(app.profileRoot, 'anthropic.dpapi')
    const pulse = await app.pulse()
    const document = await app.page.evaluate(() => ({ url: location.href, readyState: window.document.readyState }))
    assertOwnedPulse(pulse, { pid: app.pid, runId: app.runId, profile: app.profileName }, document)
    const sessionFile = path.join(app.profileRoot, 'control', 'session.json')
    const info = await lstat(sessionFile)
    if (info.isSymbolicLink() || info.nlink !== 1 || info.mtimeMs < app.startedAt - 1000) throw privateFailure()
    const session = JSON.parse(await readFile(sessionFile, 'utf8'))
    if (session.schema !== TEST_MODE_CAPABILITY || session.pid !== app.pid || session.runId !== app.runId
      || session.profile !== app.profileName || !Number.isInteger(session.cdpPort) || session.cdpPort < 1 || session.cdpPort > 65535
      || document.url !== app.page.url()) throw privateFailure()
    const response = await fetch(`http://127.0.0.1:${session.cdpPort}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw privateFailure()
    const targets = await response.json() as any[]
    const matches = targets.filter(target => target.type === 'page' && target.url === document.url)
    if (matches.length !== 1) throw privateFailure()
    const target = matches[0], url = new URL(target.webSocketDebuggerUrl)
    if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port) !== session.cdpPort
      || url.pathname !== `/devtools/page/${target.id}` || url.username || url.password || url.search || url.hash) throw privateFailure()
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(privateFailure()) }, 3000)
      socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      socket.addEventListener('error', () => { clearTimeout(timer); reject(privateFailure()) }, { once: true })
    })
    let next = 0
    const pending = new Map<number, { resolve: (value: any) => void; reject: () => void; timer: ReturnType<typeof setTimeout> }>()
    const fail = () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject() }; pending.clear() }
    socket.addEventListener('error', fail); socket.addEventListener('close', fail)
    socket.addEventListener('message', event => {
      try {
        const message = JSON.parse(String(event.data)), item = pending.get(message.id)
        if (!item) return
        pending.delete(message.id); clearTimeout(item.timer)
        if (message.error || message.result?.exceptionDetails) item.reject()
        else item.resolve(message.result)
      } catch { fail() }
    })
    return {
      send: (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++next
        const timer = setTimeout(() => { pending.delete(id); reject(privateFailure()) }, 5000)
        pending.set(id, { resolve, reject: () => reject(privateFailure()), timer })
        try { socket.send(JSON.stringify({ id, method, params })) } catch { fail() }
      }),
      close: () => { fail(); socket.close() },
    }
  } catch { throw privateFailure() }
}

/** Caller MUST hold app.withPrivateInput across open → seal/fill → save; never resume capture with a populated field. */
export async function sealClaudeKeyFromField(app: InstalledApp): Promise<void> {
  if (!app.privateInputActive) throw privateFailure()
  const cdp = await rawTarget(app)
  let secret = ''
  try {
    const deadline = Date.now() + 10 * 60_000
    while (Date.now() < deadline) {
      const state = await cdp.send('Runtime.evaluate', { expression: `(()=>{const f=document.querySelectorAll(${JSON.stringify(keySelector)});return f.length===1&&document.activeElement!==f[0]&&/^sk-ant-[A-Za-z0-9_-]{12,}$/.test(f[0].value.trim())})()`, returnByValue: true })
      if (state.result?.value === true) break
      await pause(250)
    }
    const result = await cdp.send('Runtime.evaluate', { expression: `(()=>{const f=document.querySelectorAll(${JSON.stringify(keySelector)});if(f.length!==1)throw Error('private_field_unavailable');return f[0].value.trim()})()`, returnByValue: true })
    secret = result.result?.value
    if (typeof secret !== 'string' || secret.length > 8192 || !/^sk-ant-[A-Za-z0-9_-]{12,}$/u.test(secret)) throw privateFailure()
    const encrypted = await dpapi('protect', secret)
    secret = ''
    if (!/^[A-Za-z0-9+/]{80,65536}={0,2}$/u.test(encrypted)) throw privateFailure()
    const destination = await credentialPath(app.profileRoot, 'anthropic.dpapi')
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
    await credentialPath(app.profileRoot, 'anthropic.dpapi')
    const temporary = destination + '.' + randomUUID() + '.tmp'
    await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 })
    await rename(temporary, destination)
  } catch { throw privateFailure() }
  finally { secret = ''; cdp.close() }
}

export async function fillClaudeKeyFromFixture(app: InstalledApp): Promise<void> {
  if (!app.privateInputActive) throw privateFailure()
  const cdp = await rawTarget(app)
  let secret = ''
  try {
    const encrypted = await readFile(await credentialPath(app.profileRoot, 'anthropic.dpapi'), 'utf8')
    if (!/^[A-Za-z0-9+/]{80,65536}={0,2}$/u.test(encrypted)) throw privateFailure()
    secret = await dpapi('unprotect', encrypted)
    if (secret.length > 8192 || !/^sk-ant-[A-Za-z0-9_-]{12,}$/u.test(secret)) throw privateFailure()
    const focused = await cdp.send('Runtime.evaluate', { expression: `(()=>{const f=document.querySelectorAll(${JSON.stringify(keySelector)});if(f.length!==1||f[0].type!=='password'||!f[0].isConnected)return false;f[0].value='';f[0].focus();return document.activeElement===f[0]})()`, returnByValue: true })
    if (focused.result?.value !== true) throw privateFailure()
    await cdp.send('Input.insertText', { text: secret })
    secret = ''
    const filled = await cdp.send('Runtime.evaluate', { expression: `(()=>{const f=document.querySelectorAll(${JSON.stringify(keySelector)});return f.length===1&&f[0].value.length>0&&f[0].type==='password'})()`, returnByValue: true })
    if (filled.result?.value !== true) throw privateFailure()
  } catch { throw privateFailure() }
  finally { secret = ''; cdp.close() }
}
