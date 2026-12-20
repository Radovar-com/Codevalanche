// Ștacheta de publicare: pornește EXE-ul dat în modul de test, pe un profil NOU și izolat
// (APPDATA = <rezultate>/profil), și se atașează prin CDP la WebView2.
// Nu folosește profilul serial comun al Playlistului, nu atinge %APPDATA%\creator-desktop.
// Implementează portul structural JourneyApp, ca helperii din teste/lib/user-journeys.ts să poată fi refolosiți.
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { assertCleanExit } from '../lib/installed-guard.mjs'

type PlaylistWindow = Window & { __CODEVALANCHE_PLAYLIST__?: boolean; __TAURI_INTERNALS__?: { invoke<T>(cmd: string, args?: unknown): Promise<T> } }
export type Pulse = Record<string, any> & { testMode: boolean; profile: string; runId: string; pid: number; version: string; loggedIn: boolean; codexFound: boolean; claudeFound: boolean; homeReadyAtEpochMs: number | null }

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
export const PROFILE_NAME = 'creator-desktop-test'

type QaLane = 1 | 2 | 3 | 4
export function stachetaEnv(isolatedLane?: QaLane) {
  const exe = process.env.STACHETA_EXE
  const appData = process.env.STACHETA_APPDATA
  const results = process.env.STACHETA_REZULTATE
  if (!exe || !appData || !results) throw new Error('Runnerul ștachetei nu a dat STACHETA_EXE, STACHETA_APPDATA și STACHETA_REZULTATE.')
  const lower = path.resolve(appData).toLowerCase()
  const real = path.join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming').toLowerCase()
  const preparedLane = isolatedLane !== undefined && process.env.STACHETA_QA_PREPARED_LANE === String(isolatedLane)
  if ((lower === real && !preparedLane) || lower.includes('\\creator-desktop')) throw new Error('Profilul ștachetei trebuie să fie un folder nou sau o bandă QA numerotată explicit.')
  return { exe: path.resolve(exe), appData: path.resolve(appData), results: path.resolve(results), expectedVersion: process.env.STACHETA_VERSIUNE || null }
}

// Folderul Chrome dedicat contului de test (STACHETA_CONT_BROWSER). Niciodată profilul Chrome principal al ownerului.
export function contBrowser(): string | null {
  const raw = process.env.STACHETA_CONT_BROWSER?.trim()
  if (!raw) return null
  const folder = path.resolve(raw)
  if (folder.toLowerCase().includes('\\google\\chrome\\user data')) throw new Error('STACHETA_CONT_BROWSER nu poate fi profilul Chrome principal; folosește folderul dedicat ștachetei.')
  return folder
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => port > 1024 && port !== 3000 ? resolve(port) : freePort().then(resolve, reject))
    })
  })
}

// The robot runs inside an agent (Claude Code, Codex): its own variables (CLAUDECODE, ANTHROPIC_BASE_URL,
// CLAUDE_CODE_*, CODEX_*, the update token...) must not reach the app, or the app's CLIs read the agent's
// session instead of the person's login (22 Nov 2026: Codex and Claude "native_setup_readback_failed").
// A person starts the app from Explorer with none of them.
const AGENT_ENV = /^(?:CLAUDE|ANTHROPIC_|CODEX_|OPENAI_|CREATOR_DESKTOP_|CODEVALANCHE_|MCP_|NODE_OPTIONS$)/iu
export function cleanAppEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !AGENT_ENV.test(key))) as NodeJS.ProcessEnv
}

export class StachetaApp {
  /** Copia aplicației care pornește. Se schimbă doar prin `repornesteCu` (proba de actualizare și întoarcere). */
  exe: string
  readonly profileRoot: string
  readonly appData: string
  runId: string
  startedAt = 0
  browser: Browser | null = null
  context!: BrowserContext
  page!: Page
  private child: ChildProcess | null = null
  private authChild: ChildProcess | null = null
  private readonly isolatedLane?: QaLane
  private stderrTail = ''

  constructor(exe: string, appData: string, isolatedLane?: QaLane) {
    this.isolatedLane = isolatedLane
    this.exe = exe; this.appData = appData; this.profileRoot = path.join(appData, isolatedLane ? `${PROFILE_NAME}-${isolatedLane}` : PROFILE_NAME)
    this.runId = 'stacheta-' + randomUUID().replace(/-/gu, '').slice(0, 20)
  }

  static async launch(isolatedLane?: QaLane) {
    const env = stachetaEnv(isolatedLane)
    await mkdir(env.appData, { recursive: true })
    const app = new StachetaApp(env.exe, env.appData, isolatedLane)
    try {
      await app.start()
    } catch (error) {
      if (app.isRunning()) app.ucide()
      await app.browser?.close().catch(() => {})
      throw error
    }
    return app
  }

  // Pe desktopul separat `child` e lansatorul; aplicația are propriul număr de proces.
  private appPid = 0
  cdpPort = 0
  get pid() { return this.appPid || (this.child?.pid ?? 0) }
  private ucide() {
    if (this.appPid) try { process.kill(this.appPid) } catch { /* deja oprită */ }
    this.child?.kill()
  }
  isRunning() { return !!this.child && this.child.exitCode === null && this.child.signalCode === null }

  private async start() {
    this.stderrTail = ''
    const port = this.isolatedLane ? 49220 + this.isolatedLane : await freePort()
    this.startedAt = Date.now()
    // Maintainer, 25 nov 2026: ferestrele testelor îi acopereau un monitor, clipeau în temă deschisă și îi luau tastatura.
    // STACHETA_FEREASTRA alege unde stă fereastra aplicației de test:
    //   desktop  (implicit) pe un desktop Windows separat: nu se vede și nu poate lua fereastra activă a omului;
    //   deoparte pe desktopul omului, dar în afara monitoarelor (îi mai poate lua tastatura câteva secunde la pornire);
    //   vizibila la vedere, pentru diagnostic.
    // Dacă desktopul separat nu pornește aplicația, se trece singur pe „deoparte”.
    const args = ['--test-mode', '--test-run-id=' + this.runId, '--test-cdp-port=' + port]
    // Native numbered lanes project dedicated CLI homes and clear provider secrets.
    if (this.isolatedLane) args.push('--test-lane=' + this.isolatedLane)
    const env: NodeJS.ProcessEnv = { ...cleanAppEnv(), APPDATA: this.appData }
    // STACHETA_APP_ENV: variabile alese de proba (JSON), puse dupa curatare; ex. motorul local cu modelele deja descarcate.
    if (process.env.STACHETA_APP_ENV) Object.assign(env, JSON.parse(process.env.STACHETA_APP_ENV))
    if (this.isolatedLane) {
      const home = path.join(this.profileRoot, 'agent-home')
      const windowsHome = path.join(this.profileRoot, 'qa-windows-home')
      const local = path.join(windowsHome, 'AppData', 'Local')
      for (const folder of [this.appData, this.profileRoot, home, windowsHome, path.dirname(local), local]) {
        const entry = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (entry && (!entry.isDirectory() || entry.isSymbolicLink() || (await realpath(folder)).toLowerCase() !== path.resolve(folder).toLowerCase())) {
          throw Error('Banda QA nu poate folosi directoare redirecționate.')
        }
      }
      await mkdir(local, { recursive: true })
      if (this.isolatedLane === 3 || this.isolatedLane === 4) {
        // ACP can recognize additional vendor homes and tokens. Give it only OS launch variables.
        const osVariable = /^(?:path|systemroot|windir|comspec|systemdrive|processor_architecture|programfiles(?:\(x86\))?|programw6432|programdata|pathext|psmodulepath)$/iu
        for (const key of Object.keys(env)) if (!osVariable.test(key)) delete env[key]
        const temp = path.join(local, 'Temp')
        await mkdir(temp, { recursive: true })
        Object.assign(env, { APPDATA: this.appData, TEMP: temp, TMP: temp })
      }
      // The shell also has a few OS home fallbacks outside the CLI launch projection.
      Object.assign(env, { HOME: home, USERPROFILE: windowsHome, LOCALAPPDATA: local, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') })
      for (const key of Object.keys(env).filter(name => name.toLowerCase() === 'path')) {
        env[key] = env[key]?.split(path.delimiter).filter(item => !/(?:^|[\\/])(?:\.codex|\.claude|creator-desktop)(?:[\\/]|$)/iu.test(item)).join(path.delimiter)
      }
    }
    const jurnal = process.env.STACHETA_REZULTATE ? path.join(process.env.STACHETA_REZULTATE, 'fereastra.log') : null
    const noteaza = (text: string) => { if (jurnal) try { appendFileSync(jurnal, `${new Date().toISOString().slice(11, 23)} ${text}
`) } catch { /* jurnalul e doar ajutor */ } }
    let mod = process.env.STACHETA_FEREASTRA ?? 'desktop'
    this.appPid = 0
    if (mod === 'desktop') {
      const lansator = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./lansator-desktop.ps1', import.meta.url)),
        '-Exe', this.exe, '-Argumente', args.join(' ')],
      { cwd: path.dirname(this.exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, STACHETA_PSMODULEPATH: env.PSModulePath ?? '<lipsa>' } })
      let iesire = ''
      lansator.stdout?.on('data', chunk => { iesire += String(chunk); const m = iesire.match(/PID (\d+)/u); if (m) this.appPid = Number(m[1]) })
      lansator.stderr?.on('data', chunk => { this.stderrTail = (this.stderrTail + String(chunk)).slice(-8192) })
      for (const limita = Date.now() + 20_000; Date.now() < limita && !this.appPid && lansator.exitCode === null;) await pause(25)
      if (this.appPid) { this.child = lansator; noteaza(`desktop separat: aplicația ${this.appPid} pornită de lansatorul ${lansator.pid}`) }
      else { lansator.kill(); mod = 'deoparte'; noteaza(`desktop separat: lansatorul nu a pornit aplicația (${this.stderrTail.trim().slice(-200)}); se trece pe „deoparte”`) }
    }
    if (mod !== 'desktop') {
      // Paznicul pornește înaintea aplicației și e deja pregătit când se naște fereastra, ca ea să nu apuce să apară.
      const semn = path.join(tmpdir(), `stacheta-fereastra-${process.pid}-${Date.now()}`)
      if (mod !== 'vizibila') {
        spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./fereastra-deoparte.ps1', import.meta.url)),
          '-FisierPid', semn + '.pid', '-Gata', semn + '.gata', ...(jurnal ? ['-Jurnal', jurnal] : [])],
        { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined)
        for (const limita = Date.now() + 8000; Date.now() < limita && !existsSync(semn + '.gata');) await pause(25)
      }
      this.child = spawn(this.exe, args, { cwd: path.dirname(this.exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env })
      if (mod !== 'vizibila' && this.child.pid) writeFileSync(semn + '.pid', String(this.child.pid))
      this.child.stderr?.on('data', chunk => { this.stderrTail = (this.stderrTail + String(chunk)).slice(-8192) })
    }
    let spawnError: Error | null = null
    this.child!.once('error', error => { spawnError = error })
    // A debug candidate verifies the staged native binaries before Studio is admitted.
    const startupTimeout = this.isolatedLane ? 180_000 : 60_000
    const deadline = Date.now() + startupTimeout
    const sessionPath = path.join(this.profileRoot, 'control', 'session.json')
    let ready = false
    while (Date.now() < deadline && !spawnError && this.isRunning()) {
      try {
        const session = JSON.parse(await readFile(sessionPath, 'utf8'))
        const file = await stat(sessionPath)
        ready = session.pid === this.pid && session.runId === this.runId && session.cdpPort === port && file.mtimeMs >= this.startedAt - 1000
      } catch { /* încă nu a scris chitanța de pornire */ }
      if (ready) break
      await pause(100)
    }
    if (!ready) {
      const refusal = this.stderrTail.match(/playlist_[a-z_]+/u)?.[0] ?? 'necunoscut'
      if (this.isRunning()) this.ucide()
      throw new Error(`EXE-ul nu a pornit în modul de test (cod de ieșire ${this.child?.exitCode}, motiv ${refusal}${spawnError ? ', ' + String(spawnError) : ''}).`)
    }
    while (Date.now() < deadline && this.isRunning()) {
      try { if ((await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })).ok) break } catch { /* încă nu */ }
      await pause(100)
    }
    this.cdpPort = port
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 })
    this.context = this.browser.contexts()[0]!
    if (!this.context) throw new Error('WebView2 nu a oferit contextul aplicației.')
    // Tema: întunecată implicit, ca ce se mai vede să nu clipească. STACHETA_TEMA=light|dark|sistem.
    await this.admitStudio(deadline, startupTimeout, process.env.STACHETA_TEMA ?? 'dark')
    if (this.isolatedLane) return // These probes observe only the account already authenticated in their lane.
    this.authChild = spawn(process.execPath, [fileURLToPath(new URL('./auth-browser-stacheta.mjs', import.meta.url)),
      `--profile-root=${this.profileRoot}`, `--owner-pid=${this.pid}`, `--run-id=${this.runId}`, `--started-at=${this.startedAt}`,
      `--interactive=${process.env.STACHETA_CONT_INTERACTIV === '1' ? '1' : '0'}`,
      ...(contBrowser() ? [`--browser-root=${contBrowser()}`] : []),
      // Oprită implicit; o pornește numai STACHETA_APROBARE_AUTOMATA=1 (și numai pe folderul Chrome al ștachetei).
      ...(process.env.STACHETA_APROBARE_AUTOMATA === '1' ? ['--aprobare-automata=1'] : [])],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, DEBUG: '', PWDEBUG: '0' } })
    this.authChild.on('error', () => {})
  }

  private async admitStudio(deadline: number, startupTimeout: number, tema: string) {
    type Step = 'document' | 'playlist_health' | 'emulateMedia'
    let failedStep: Step | undefined
    let admitted = false
    while (Date.now() < deadline && this.isRunning() && !admitted) {
      for (const page of this.context.pages()) {
        let step: Step = 'document'
        try {
          if (!await page.evaluate(() => (window as PlaylistWindow).__CODEVALANCHE_PLAYLIST__ === true)) continue
          step = 'playlist_health'
          const pulse = await page.evaluate(() => (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke<Pulse>('playlist_health'))
          if (pulse.testMode === true && pulse.pid === this.pid && pulse.runId === this.runId && pulse.profile === path.basename(this.profileRoot)) {
            if (tema === 'light' || tema === 'dark') {
              step = 'emulateMedia'
              await page.emulateMedia({ colorScheme: tema })
            }
            this.page = page; admitted = true; break
          }
        } catch {
          // A loading document on another page must not hide a later failure in Studio.
          if (!failedStep || failedStep === 'document' || step === 'emulateMedia') failedStep = step
        }
      }
      if (!admitted) await pause(100)
    }
    if (!admitted) {
      if (this.isolatedLane && process.env.STACHETA_REZULTATE) {
        const skeleton = this.context.pages().find(page => page.url() === 'http://tauri.localhost/studio-skeleton.html')
        await skeleton?.screenshot({ path: path.join(process.env.STACHETA_REZULTATE, `pornire-lane-${this.isolatedLane}.png`), timeout: 3000 }).catch(() => {})
      }
      if (this.isRunning()) this.ucide()
      const reason = failedStep === 'emulateMedia'
        ? 'Puls confirmat, aplicarea temei a eșuat la emulateMedia'
        : failedStep ? `Eroare la verificarea paginii de test în etapa ${failedStep}`
        : 'Aplicația nu a confirmat pulsul modului de test'
      throw new Error(`${reason} (limită ${startupTimeout / 1000} s).`)
    }
  }

  async pulse(): Promise<Pulse> {
    const deadline = Date.now() + 10_000
    for (;;) {
      try {
        const value = await this.page.evaluate(() => (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke<Pulse>('playlist_health'))
        if (value.pid !== this.pid || value.runId !== this.runId) throw new Error('Pulsul nu aparține instanței ștachetei.')
        ;(value as any).homeReadyMs = value.homeReadyAtEpochMs ? value.homeReadyAtEpochMs - this.startedAt : null
        return value
      } catch (error) {
        if (!(error instanceof Error) || !/Execution context was destroyed|Cannot find context/u.test(error.message) || Date.now() > deadline) throw error
        await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      }
    }
  }

  /** Câmpurile private (parole/chei) nu ajung în dovezi: nu facem capturi în timpul operației. */
  async withPrivateInput<T>(operation: () => Promise<T>): Promise<T> { return operation() }

  async quitWithConfirmation() {
    await this.page.evaluate(() => (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke('window_close'))
    const confirmation = this.page.getByTestId('codevalanche-restart-confirmation')
    await confirmation.waitFor({ state: 'visible' })
    try {
      await confirmation.getByTestId('codevalanche-restart-confirmation-confirm').click()
    } catch (error) {
      if (this.isRunning() && !this.page.isClosed()) throw error
    }
    await this.waitForExit(30_000)
    if (!this.child || this.isRunning()) throw new Error('Aplicația de test nu a încheiat oprirea după confirmare.')
    assertCleanExit({ code: this.child.exitCode, signal: this.child.signalCode })
  }

  async stop() {
    this.authChild?.stdin?.end('stop\n')
    this.authChild = null
    if (!this.child || !this.isRunning()) { await this.browser?.close().catch(() => {}); return }
    // Close din UI (poarta proprie de salvare), apoi numai procesul nostru, după PID — niciodată după nume.
    await this.page.evaluate(() => (window as PlaylistWindow).__TAURI_INTERNALS__!.invoke('window_close')).catch(() => {})
    const graceful = await this.waitForExit(30_000).then(() => !this.isRunning())
    await this.browser?.close().catch(() => {})
    if (!graceful && this.isRunning()) this.ucide()
    await this.waitForExit(10_000)
  }

  /** După ce moare procesul paginii, legătura veche a probei rămâne „crashed”: se leagă din nou de aceeași aplicație,
   *  pe același port, la documentul Studio reîncărcat. Nu atinge aplicația. Întoarce false dacă nu l-a găsit. */
  async reataseaza(timeoutMs = 30_000, oricePagina = false) {
    const deadline = Date.now() + timeoutMs
    await this.browser?.close().catch(() => {})
    while (Date.now() < deadline && this.isRunning()) {
      try {
        this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`, { timeout: 5_000 })
        this.context = this.browser.contexts()[0]!
        for (const page of this.context?.pages() ?? []) {
          if (oricePagina && Date.now() > deadline - timeoutMs / 2) { this.page = page; return true }
          try {
            if (await page.evaluate(() => (window as PlaylistWindow).__CODEVALANCHE_PLAYLIST__ === true)) { this.page = page; return true }
          } catch { /* încă se încarcă */ }
        }
        await this.browser.close().catch(() => {})
      } catch { /* portul nu răspunde încă */ }
      await pause(500)
    }
    return false
  }

  async restart() { await this.stop(); this.runId = 'stacheta-' + randomUUID().replace(/-/gu, '').slice(0, 20); await this.start() }

  /** Oprire bruscă, ca la o pană de curent sau un „End task”: procesul aplicației moare fără să apuce să salveze. */
  async omoara() {
    if (this.isRunning()) this.ucide()
    await this.waitForExit(15_000)
    await this.browser?.close().catch(() => {})
  }

  /** Închide aplicația și pornește altă copie (altă versiune) pe ACELAȘI profil. */
  async repornesteCu(exe: string) {
    await this.stop()
    this.exe = path.resolve(exe)
    this.runId = 'stacheta-' + randomUUID().replace(/-/gu, '').slice(0, 20)
    await this.start()
  }

  async waitForExit(timeoutMs: number) {
    const deadline = Date.now() + timeoutMs
    while (this.isRunning() && Date.now() < deadline) await pause(50)
  }
}
