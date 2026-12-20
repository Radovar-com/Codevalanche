import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertInstalledExecutable, assertOwnedPulse, assertCleanExit, assertTestInstallReceipt,
  describePlaylistStartupRefusal, TEST_MODE_CAPABILITY, FOUR_LANES_CAPABILITY,
} from './installed-guard.mjs'
import { resolveRunTestProfile } from './playlist.mjs'
import { chaosScenarioForTest, missionScenarioForTest, playlistLane } from './lanes.mjs'
import { stageMissionScenario } from './mission-scenario.mjs'
import { runEnvironment } from './report-files.mjs'
import { laneInstallRoot, assertLaneExecutableHash } from './report-preflight.mjs'
import { PLAYLIST_TEST_IDS } from '../../components/ui/test-ids.ts'

export type Pulse = {
  schema: string; testMode: boolean; profile: string; runId: string; pid: number; version: string
  started: boolean; loggedIn: boolean | null; rustActive: boolean; nodeRunning: boolean | null
  activeRuns: number | null; visible: boolean | null; codexFound: boolean; claudeFound: boolean
  homeReadyMs?: number | null
  homeReadyAtEpochMs?: number | null
  missionScenario?: string | null
  chaosScenario?: string | null
  missionCliIdentity?: string | null
}
type PlaylistWindow = Window & {
  __CODEVALANCHE_PLAYLIST__?: boolean
  __TAURI_INTERNALS__?: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> }
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function freePort(requested = 0): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen({ port: requested, host: '127.0.0.1', exclusive: true }, resolve) })
  const address = server.address()
  if (!address || typeof address === 'string' || address.port === 3000) throw new Error('Nu s-a putut rezerva portul local de test.')
  const port = address.port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

/** No dev server, imported app code, route mocks or personal-profile attachment. */
export class InstalledApp {
  readonly events = new EventEmitter()
  readonly exe: string
  readonly sha256: string
  readonly profileRoot: string
  readonly runId: string
  readonly missionScenario?: string
  readonly chaosScenario?: string
  page!: Page
  context!: BrowserContext
  browser!: Browser
  startedAt = 0
  private child: ChildProcess | null = null
  private drainedWebViewOwner: ChildProcess | null = null
  private webViewObserver: { owner: ChildProcess; process: ChildProcess; drained: Promise<void>; draining: boolean } | null = null
  private authChild: ChildProcess | null = null
  private privateInputDepth = 0
  private nativeStderrTail = ''
  private constructor(exe: string, profileRoot: string, runId: string, sha256: string, missionScenario?: string, chaosScenario?: string) {
    this.exe = exe; this.profileRoot = profileRoot; this.runId = runId; this.sha256=sha256
    this.missionScenario = missionScenario
    this.chaosScenario = chaosScenario
  }

  static async launch(testId?: string): Promise<InstalledApp> {
    const exe = process.env.PLAYLIST_EXE
    const runId = process.env.PLAYLIST_RUN_ID
    if (!exe || !runId || !/^[a-z0-9_-]{1,80}$/iu.test(runId)) throw new Error('Runnerul nu a pregătit executabilul și identificarea rulării.')
    const expected = await realpath(resolveRunTestProfile())
    const profile = await realpath(process.env.PLAYLIST_PROFILE_ROOT ?? expected)
    if (profile.toLowerCase() !== expected.toLowerCase()) throw new Error('Profilul runnerului nu este profilul separat de test.')
    const realExe = await realpath(exe)
    const missionScenario = missionScenarioForTest(testId, process.env.PLAYLIST_LANE)
    const chaosScenario = chaosScenarioForTest(testId, process.env.PLAYLIST_LANE, process.env.PLAYLIST_SET)
    const executableBytes = await readFile(realExe)
    assertLaneExecutableHash(executableBytes, process.env.PLAYLIST_LANE_EXE_SHA256)
    const roots = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    ].filter((value):value is string=>!!value)
    for(const root of [...roots]){try{roots.push(await realpath(root))}catch{/* Optional installation root is absent. */}}
    const sha256=createHash('sha256').update(executableBytes).digest('hex')
    const installRoot = laneInstallRoot(realExe, executableBytes, profile, process.env.PLAYLIST_LANE)
    const ownedInstall=path.join(installRoot,'installed')
    const rehearsal = realExe.toLowerCase().startsWith(ownedInstall.toLowerCase() + path.sep)
    if ((missionScenario || chaosScenario) && !rehearsal) throw new Error('CLI-ul simulat cere instalarea de probă verificată.')
    if(rehearsal){
      const receipt=JSON.parse(await readFile(path.join(installRoot,'control/test-install.json'),'utf8'))
      assertTestInstallReceipt(realExe,sha256,receipt);roots.push(ownedInstall)
    }
    assertInstalledExecutable(realExe, executableBytes, roots)
    if (chaosScenario) await stageMissionScenario(runEnvironment(), chaosScenario)
    const app = new InstalledApp(realExe, profile, runId, sha256, missionScenario, chaosScenario)
    await app.start()
    return app
  }

  get profileName(): string { return path.basename(this.profileRoot) }

  private identity() {
    return { pid: this.pid, runId: this.runId, profile: this.profileName,
      missionScenario: this.missionScenario, chaosScenario: this.chaosScenario }
  }

  testModeArguments(port: number): string[] {
    const lane = process.env.PLAYLIST_LANE
    return ['--test-mode', '--test-run-id=' + this.runId,
      '--test-cdp-port=' + (lane ? playlistLane(lane).cdpPort : port),
      ...(lane ? ['--test-lane=' + lane] : []),
      ...(this.missionScenario ? ['--test-missions=' + this.missionScenario] : []),
      ...(this.chaosScenario ? ['--test-chaos=' + this.chaosScenario] : [])]
  }

  get pid(): number { return this.child?.pid ?? 0 }
  isRunning(): boolean { return !!this.child && this.child.exitCode === null && this.child.signalCode === null }
  lifecycleSnapshot() {
    return { pid: this.pid, mainRunning: this.isRunning(), exitCode: this.child?.exitCode ?? null,
      signal: this.child?.signalCode ?? null, browserConnected: this.browser?.isConnected() ?? false,
      pageClosed: this.page ? this.page.isClosed() : null }
  }
  nativeFailureHints() {
    return { panicDetected: /panicked at|panic in a function that cannot unwind/iu.test(this.nativeStderrTail),
      panicLocation: this.nativeStderrTail.match(/panicked at ([a-zA-Z0-9_./\\:\- ]+:\d+:\d+)/u)?.[1] ?? null,
      cannotUnwind: /cannot unwind/iu.test(this.nativeStderrTail),
      runtimeDropInAsync: /Cannot drop a runtime in a context where blocking is not allowed/iu.test(this.nativeStderrTail) }
  }
  get privateInputActive(): boolean { return this.privateInputDepth > 0 }

  /** Sensitive values never enter recording, exception causes or public attachments. */
  async withPrivateInput<T>(operation: () => Promise<T>): Promise<T> {
    this.privateInputDepth++
    let completed = false
    try {
      if (this.privateInputDepth === 1) await this.notify('beforePrivateInput')
      const result = await operation()
      if (this.privateInputDepth === 1 && this.isRunning()) {
        const populated = await this.readAcrossNavigation(() => this.page.evaluate(() => Array.from(document.querySelectorAll('input[type="password"]'))
          .some(field => field instanceof HTMLInputElement && field.value.length > 0)))
        if (populated) throw new Error('private_input_not_cleared')
      }
      completed = true
      return result
    } catch {
      try { await this.stop() } catch { /* Keep the public error free of private provider responses. */ }
      throw new Error('Operația cu datele dedicate nu a fost confirmată; detaliile private nu sunt atașate raportului.')
    } finally {
      this.privateInputDepth--
      if (completed && this.privateInputDepth === 0 && this.isRunning()) await this.notify('afterPrivateInput')
    }
  }

  private async notify(event: string, value?: unknown) {
    for (const listener of this.events.listeners(event)) await listener(value)
  }

  private async readAcrossNavigation<T>(operation: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 5000
    while (true) {
      try { return await operation() }
      catch (error) {
        if (!(error instanceof Error) || !/Execution context was destroyed|Cannot find context with specified/u.test(error.message)
            || !this.isRunning() || this.page.isClosed() || Date.now() >= deadline) throw error
        await this.page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) })
      }
    }
  }

  private async start() {
    this.nativeStderrTail = ''
    const lane = process.env.PLAYLIST_LANE
    const port = await freePort(lane ? playlistLane(lane).cdpPort : 0)
    this.startedAt = Date.now()
    this.child = spawn(this.exe, this.testModeArguments(port), {
      cwd: path.dirname(this.exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env,APPDATA:path.dirname(this.profileRoot) },
    })
    let spawnError = false
    this.child.once('error', () => { spawnError = true })
    let startupRefusal = 'unknown'
    let stderrTail = ''
    const refusals = ['playlist_profile_file_unavailable', 'playlist_profile_unavailable', 'playlist_profile_hardlink_refused',
      'playlist_profile_reparse_refused', 'playlist_instance_running', 'playlist_log_unavailable', 'playlist_control_unavailable',
      'playlist_session_unavailable', 'playlist_profile_invalid', 'playlist_mode_required']
    this.child.stderr?.on('data', chunk => {
      // Keep no raw output in evidence. Only fixed, non-secret startup reasons
      // may leave this bounded transient buffer.
      stderrTail = (stderrTail + String(chunk)).slice(-4096)
      this.nativeStderrTail = (this.nativeStderrTail + String(chunk)).slice(-64_000)
      startupRefusal = refusals.find(code => stderrTail.includes(code)) ?? startupRefusal
    })
    const deadline = Date.now() + 25_000
    const sessionPath = path.join(this.profileRoot, 'control', 'session.json')
    try {
      let sessionReady = false
      while (Date.now() < deadline && !spawnError && this.isRunning()) {
        try {
          const session = JSON.parse(await readFile(sessionPath, 'utf8'))
          const file = await stat(sessionPath)
          sessionReady = session.schema === TEST_MODE_CAPABILITY && session.pid === this.pid && session.runId === this.runId
            && session.profile === this.profileName && (!lane || session.laneCapability === FOUR_LANES_CAPABILITY)
            && session.cdpPort === port && file.mtimeMs >= this.startedAt - 1000
        } catch { /* The owned process has not written its admission receipt yet. */ }
        if (sessionReady) break
        await pause(50)
      }
      if (!sessionReady) throw new Error(describePlaylistStartupRefusal({
        code: this.child.exitCode, signal: this.child.signalCode, refusal: startupRefusal, stderrTail,
      }))
      while (Date.now() < deadline && this.isRunning()) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })
          if (response.ok) break
        } catch { /* Wait only for this process's explicitly chosen loopback port. */ }
        await pause(50)
      }
      this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 3000 })
      this.context = this.browser.contexts()[0]
      if (!this.context) throw new Error('WebView2 nu a oferit contextul aplicației de test.')
      let admitted = false
      while (Date.now() < deadline && this.isRunning()) {
        for (const page of this.context.pages()) {
          try {
            // Never inspect, record or click a target until the native mode attests it.
            const marked = await page.evaluate(() => (window as PlaylistWindow).__CODEVALANCHE_PLAYLIST__ === true)
            if (!marked) continue
            const pulse = await page.evaluate(async () => {
              const host = (window as PlaylistWindow).__TAURI_INTERNALS__
              if (!host) throw new Error('Pulsul aplicației nu este încă disponibil.')
              return host.invoke<Pulse>('playlist_health')
            })
            const document = await page.evaluate(() => ({ url: location.href, readyState: window.document.readyState }))
            assertOwnedPulse(pulse, this.identity(), document)
            if (page.url() !== document.url) continue
            this.page = page; admitted = true; break
          } catch { /* A skeleton may have IPC authority, but it is not the final Studio document. */ }
        }
        if (admitted) break
        await pause(50)
      }
      if (!admitted) throw new Error('Aplicația nu a confirmat pulsul și profilul de test în timpul permis.')
      await this.captureOwnedWebViews(deadline)
      if (!this.missionScenario && !this.chaosScenario) {
        this.authChild=spawn(process.execPath,[fileURLToPath(new URL('./auth-browser.mjs',import.meta.url)),`--owner-pid=${this.pid}`,`--run-id=${this.runId}`,`--started-at=${this.startedAt}`,`--interactive=${process.env.PLAYLIST_AUTH_INTERACTIVE==='1'?'1':'0'}`],{
          cwd:path.dirname(this.exe),windowsHide:true,stdio:['pipe','ignore','ignore'],env:{...process.env,APPDATA:path.dirname(this.profileRoot),DEBUG:'',PWDEBUG:'0'},
        })
        this.authChild.on('error',()=>{})
      }
      await this.notify('page', this.page)
    } catch (error) {
      // Only the process spawned above can be terminated. No taskkill by name.
      if (this.isRunning()) this.child?.kill()
      throw error
    }
  }

  async pulse(): Promise<Pulse> {
    const value = await this.readAcrossNavigation(() => this.page.evaluate(async () => {
      const host = (window as PlaylistWindow).__TAURI_INTERNALS__
      if (!host || (window as PlaylistWindow).__CODEVALANCHE_PLAYLIST__ !== true) throw new Error('Instanța de test nu este disponibilă.')
      return host.invoke<Pulse>('playlist_health')
    }))
    assertOwnedPulse(value, this.identity())
    value.homeReadyMs = value.homeReadyAtEpochMs ? value.homeReadyAtEpochMs - this.startedAt : null
    return value
  }

  async beginTest(testId: string): Promise<Pulse> {
    // Guest admission can reload /studio without changing its URL. Repeating
    // this logging marker is harmless; never replay a user action or assertion.
    const deadline = this.startedAt + 25_000
    while (this.isRunning() && Date.now() < deadline) {
      try {
        const pulse = await this.pulse()
        const document = await this.page.evaluate(() => ({ url: location.href, readyState: window.document.readyState }))
        assertOwnedPulse(pulse, this.identity(), document)
        await this.page.getByTestId(PLAYLIST_TEST_IDS.guest).or(this.page.getByTestId(PLAYLIST_TEST_IDS.sidebar)).first()
          .waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) })
        const generation = await this.page.evaluate(() => performance.timeOrigin)
        await this.page.evaluate(async id => {
          await (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke('playlist_action', { action: 'test.begin', screen: 'native', testId: id })
        }, testId)
        if (await this.page.evaluate(() => performance.timeOrigin) !== generation) continue
        return await this.pulse()
      } catch (error) {
        if (!(error instanceof Error) || !/Execution context was destroyed|Cannot find context with specified/u.test(error.message)
            || this.page.isClosed() || !this.isRunning()) throw error
        await this.page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) })
      }
    }
    throw new Error('Documentul Studio nu s-a stabilizat în intervalul de pornire permis.')
  }

  async waitForExit(timeout = 30_000): Promise<void> {
    const deadline = Date.now() + timeout
    while (this.isRunning() && Date.now() < deadline) await pause(25)
    if (this.isRunning()) throw new Error('Aplicația de test nu a terminat salvarea și oprirea în timpul permis.')
    if (this.child) assertCleanExit({ code: this.child.exitCode, signal: this.child.signalCode })
  }

  /** Answer the application's real quit question; never approve an agent tool. */
  async waitForClose(timeout = 30_000): Promise<void> {
    const deadline = Date.now() + timeout
    const exited = this.waitForExit(timeout)
    if (!this.isRunning() || this.page.isClosed()) return exited
    const question = this.page.getByTestId('codevalanche-restart-confirmation')
    const answer = question.waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) })
      .then(async () => {
        if (this.isRunning()) await question.getByTestId('codevalanche-restart-confirmation-confirm')
          .click({ timeout: Math.max(1, deadline - Date.now()) })
      }).catch((error: unknown) => {
        // A normal native exit closes the document before any question appears.
        if (this.isRunning() && !this.page.isClosed()) throw error
      })
    await Promise.race([exited, answer])
    await exited
  }

  async stop(): Promise<void> {
    await this.notify('beforeStop')
    const deadline = Date.now() + 30_000
    try {
      if (!this.isRunning()) {
        if(this.child) assertCleanExit({code:this.child.exitCode,signal:this.child.signalCode})
      } else {
        await this.pulse()
        await this.page.evaluate(async () => (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke('window_close'))
        await this.waitForClose(Math.max(0, deadline - Date.now()))
      }
      await this.waitForBrowserExit(deadline)
      await this.waitForOwnedWebViewExit(deadline)
    } catch (error) {
      if (this.isRunning()) this.child?.kill()
      throw error
    } finally {
      this.authChild?.stdin?.end('stop\n')
      this.authChild=null
    }
  }

  private async waitForBrowserExit(deadline: number): Promise<void> {
    const browser = this.browser
    if (!browser?.isConnected()) return
    await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); browser.off('disconnected', done); resolve() }
      const timer = setTimeout(() => {
        browser.off('disconnected', done)
        reject(new Error('Browserul instanței de test nu a confirmat închiderea înainte de resetare sau restart.'))
      }, Math.max(0, deadline - Date.now()))
      browser.on('disconnected', done)
      if (!browser.isConnected()) done()
    })
  }

  private async captureOwnedWebViews(deadline: number): Promise<void> {
    const owner = this.child
    if (!owner?.pid || !this.isRunning()) throw new Error('playlist_webview_owner_unproved')
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('playlist_webview_exit_timeout')
    const script = fileURLToPath(new URL('./wait-owned-webview-exit.ps1', import.meta.url))
    const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-ProfileRoot', this.profileRoot, '-RunId', this.runId, '-PriorPid', String(owner.pid),
      '-StartedAtEpochMs', String(this.startedAt), '-DeadlineEpochMs', String(deadline)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let readyResolve!: () => void
    let readyReject!: (error: Error) => void
    let drainResolve!: () => void
    let drainReject!: (error: Error) => void
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
    const drained = new Promise<void>((resolve, reject) => { drainResolve = resolve; drainReject = reject })
    void drained.catch(() => {})
    const fail = (code = 'playlist_webview_owner_unproved') => {
      const error = new Error(code)
      readyReject(error)
      drainReject(error)
      if (helper.stdin && !helper.stdin.destroyed && !helper.stdin.writableEnded) helper.stdin.end()
    }
    let buffer = ''
    let drainReported = false
    helper.stderr?.resume()
    helper.stdout?.on('data', chunk => {
      buffer += String(chunk)
      if (buffer.length > 128) { fail(); return }
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/u, '')
        buffer = buffer.slice(newline + 1)
        if (line === 'ready') readyResolve()
        else if (line === 'drained') drainReported = true
        else fail()
      }
    })
    helper.on('error', () => fail())
    helper.stdin?.on('error', () => fail())
    helper.on('close', code => {
      if (code === 0 && drainReported) drainResolve()
      else fail(code === 3 ? 'playlist_webview_exit_timeout' : 'playlist_webview_owner_unproved')
    })
    this.webViewObserver = { owner, process: helper, drained, draining: false }
    const timer = setTimeout(() => {
      fail('playlist_webview_exit_timeout')
      helper.stdin?.end()
    }, remaining)
    try { await ready } finally { clearTimeout(timer) }
    if (this.child !== owner || !this.isRunning()) throw new Error('playlist_webview_owner_unproved')
  }

  private async waitForOwnedWebViewExit(deadline: number): Promise<void> {
    const owner = this.child
    if (!owner || this.drainedWebViewOwner === owner) return
    if (!owner.pid || this.isRunning()) throw new Error('playlist_webview_owner_unproved')
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('playlist_webview_exit_timeout')

    const observer = this.webViewObserver
    if (!observer || observer.owner !== owner || observer.process.exitCode !== null) throw new Error('playlist_webview_owner_unproved')
    if (!observer.draining) {
      observer.draining = true
      observer.process.stdin?.write(JSON.stringify({ deadlineEpochMs: deadline }) + '\n')
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([observer.drained, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('playlist_webview_exit_timeout')), remaining)
      })])
    } finally { clearTimeout(timer) }
    if (this.child !== owner) throw new Error('playlist_webview_owner_unproved')
    this.drainedWebViewOwner = owner
  }

  async restart(): Promise<void> {
    await this.notify('beforeRestart')
    await this.stop()
    await this.start()
  }

  async terminateForTest(): Promise<void> {
    await this.pulse()
    this.child?.kill()
  }

  async recoverAfterCrash(): Promise<void> {
    if (!this.child || this.isRunning()) throw new Error('Recuperarea cere ca instanța de test să fie oprită.')
    await this.notify('beforeRestart')
    const deadline = Date.now() + 30_000
    await this.waitForBrowserExit(deadline)
    await this.waitForOwnedWebViewExit(deadline)
    this.child = null
    await this.start()
  }
}
