// Pornește aplicația construită, neschimbată, pe un profil de probă gol, cu modele false și cu mascota oprită.
// Nimic din contul, setările sau proiectele omului nu e citit: HOME, APPDATA și PATH sunt ale probei.
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { pregatesteCodex } from './codex-fals.mjs'
import { getEnvironment } from '../../lib/config/environment.ts'
import { scoateLegaturile } from './legaturi.mjs'
import { Pagina } from './pagina.mjs'
import { foldereleSistemului } from './programe.mjs'
import { panaCand } from './panacand.mjs'

const AICI = import.meta.dirname
const WINDOWS = process.platform === 'win32'
// Uneltele de Linux: pachetele gcc, xvfb, openbox, dbus-daemon, fuse3, xdotool, imagemagick, gnome-keyring.
const UNELTE = { cc: '/usr/bin/cc', xvfb: '/usr/bin/Xvfb', openbox: '/usr/bin/openbox', dbus: '/usr/bin/dbus-run-session', fusermount: '/usr/bin/fusermount3' }

export const portLiber = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
})

export class Aplicatie {
  #proces = null; #ecran = null
  constructor({ folder, codex, cont = null, folderClaude = false }) {
    this.folder = folder
    this.codex = codex
    this.cont = cont
    // Cu CLAUDE_CONFIG_DIR, Claude Code își ține contul în folderul numit: numai așa aplicația îi arată rândul „Automatic”.
    this.folderClaude = folderClaude
    this.appData = path.join(folder, 'profil')
    this.profil = path.join(this.appData, 'creator-desktop-test')
    this.live = path.join(this.profil, 'live')
    this.acasa = path.join(folder, 'acasa')
    this.agent = path.join(folder, 'agent')
    this.jurnalApp = path.join(folder, 'aplicatie.log')
    this.npm = path.join(this.appData, 'npm')
  }

  /** Conturile false, puse înainte de prima pornire. */
  pregateste() {
    mkdirSync(path.join(this.agent, 'comenzi'), { recursive: true })
    copyFileSync(path.join(AICI, 'claude-fals.mjs'), path.join(this.agent, 'claude-fals.mjs'))
    if (WINDOWS) {
      // Pe Windows aplicația pornește un Claude Code instalat cu npm numai dacă fișierul lui de pornire arată spre pachetul lui.
      const pachet = path.join(this.npm, 'node_modules', '@anthropic-ai', 'claude-code')
      mkdirSync(pachet, { recursive: true })
      writeFileSync(path.join(pachet, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.296', type: 'module', bin: { claude: 'cli.js' } }))
      writeFileSync(path.join(pachet, 'cli.js'), `import ${JSON.stringify(pathToFileURL(path.join(this.agent, 'claude-fals.mjs')).href)}\n`)
      writeFileSync(path.join(this.npm, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`)
    }
    else writeFileSync(path.join(this.agent, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(this.agent, 'claude-fals.mjs')}" "$@"\n`, { mode: 0o755 })
    writeFileSync(path.join(this.agent, 'jurnal.jsonl'), '')
    writeFileSync(path.join(this.folder, 'ca.pem'), this.codex.ca + (this.cont?.ca ?? ''))
    for (const acasa of [this.acasa, path.join(this.profil, 'agent-home')]) {
      mkdirSync(path.join(acasa, '.claude'), { recursive: true, mode: 0o700 })
      writeFileSync(path.join(acasa, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fara-valoare', refreshToken: 'fara-valoare', expiresAt: 4_102_444_800_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }), { mode: 0o600 })
      writeFileSync(path.join(acasa, ...(this.folderClaude ? ['.claude'] : []), '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000001', emailAddress: 'proba@example.invalid', organizationUuid: '00000000-0000-4000-8000-000000000002' } }))
    }
    // Fără AppData\Local în folderul de acasă, WebView2 pornește aplicația, dar nu îi mai deschide portul de probă.
    if (WINDOWS) mkdirSync(path.join(this.acasa, 'AppData', 'Local'), { recursive: true })
    mkdirSync(this.live, { recursive: true, mode: 0o700 })
    pregatesteCodex(path.join(this.live, 'providers', 'codex-subscription'), this.codex.port)
  }

  #mediu(port) {
    // Doar variabilele sistemului: cele ale unui agent în care rulează proba ar schimba conturile văzute de aplicație.
    const pastrate = WINDOWS
      ? /^(?:systemroot|windir|comspec|systemdrive|processor_architecture|number_of_processors|programfiles(?:\(x86\))?|programw6432|programdata|pathext|psmodulepath|localappdata|temp|tmp)$/iu
      : /^(?:LD_LIBRARY_PATH|TMPDIR)$/u
    const env = Object.fromEntries(Object.entries(getEnvironment()).filter(([nume]) => pastrate.test(nume)))
    const cale = foldereleSistemului(getEnvironment().Path ?? getEnvironment().PATH).join(path.delimiter)
    Object.assign(env, {
      APPDATA: this.appData, HOME: this.acasa, USERPROFILE: this.acasa,
      PATH: [WINDOWS ? this.npm : this.agent, cale].join(path.delimiter), SSL_CERT_FILE: path.join(this.folder, 'ca.pem'),
      // Nimic nu iese de pe calculator; serverele false sunt pe 127.0.0.1.
      ...(this.folderClaude ? { CLAUDE_CONFIG_DIR: path.join(this.acasa, '.claude') } : {}),
      HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    })
    if (WINDOWS) return env
    const rulare = path.join(this.folder, 'run')
    mkdirSync(rulare, { recursive: true, mode: 0o700 })
    return Object.assign(env, {
      DISPLAY: this.#ecran.nume, XDG_RUNTIME_DIR: rulare, LANG: 'C.UTF-8', LD_PRELOAD: this.#inspector(),
      WEBKIT_INSPECTOR_HTTP_SERVER: `127.0.0.1:${port}`, LIBGL_ALWAYS_SOFTWARE: '1', WEBKIT_DISABLE_COMPOSITING_MODE: '1',
      ...(process.getuid() === 0 ? { WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: '1' } : {}),
      ...(this.cont ? { PROBA_CONT_GAZDA: this.cont.gazda, PROBA_CONT_PORT: String(this.cont.port) } : {}),
    })
  }

  #inspector() {
    const biblioteca = path.join(this.folder, 'inspector.so')
    if (!existsSync(biblioteca)) execFileSync(UNELTE.cc, ['-shared', '-fPIC', '-O1', '-o', biblioteca, path.join(AICI, 'inspector-linux.c'), '-ldl'], { stdio: 'pipe' })
    return biblioteca
  }

  /** Un ecran virtual numai al probei: nu se vede și nu ia tastatura nimănui. */
  async #pornesteEcranul() {
    if (this.#ecran) return
    const server = spawn(UNELTE.xvfb, ['-displayfd', '3', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    const nume = await new Promise((resolve, reject) => { server.once('error', reject); server.stdio[3].once('data', numar => resolve(`:${String(numar).trim()}`)); setTimeout(() => reject(new Error('Xvfb nu a pornit')), 10_000).unref() })
    const ferestre = spawn(UNELTE.openbox, [], { env: { ...getEnvironment(), DISPLAY: nume }, stdio: 'ignore' })
    await new Promise((resolve, reject) => { ferestre.once('error', reject); ferestre.once('spawn', resolve) })
    this.#ecran = { nume, opreste() { ferestre.kill(); server.kill() } }
  }

  /** `pas`: din câte în câte milisecunde întreabă dacă fereastra e gata. */
  async porneste(exe, pas = 250) {
    // Urmele de cache ale pornirii dinainte: legături pe care un profil pornit din nou le refuză.
    if (!WINDOWS) {
      execFileSync('find', [this.profil, '-type', 'd', '(', '-name', 'WebKitCache', '-o', '-path', '*/.codex/tmp', '-o', '-path', '*/codex-subscription/tmp', ')', '-prune', '-exec', 'rm', '-rf', '{}', '+'])
      await this.#pornesteEcranul()
    }
    for (const { cale, catre } of scoateLegaturile(this.profil)) console.log(`       scos din profilul probei înainte de pornire: ${cale} → ${catre}`)
    const port = await portLiber()
    const argumente = ['--test-mode', '--test-run-id=zilnic', ...(WINDOWS ? [`--test-cdp-port=${port}`] : [])]
    const jurnal = openSync(this.jurnalApp, 'a')
    const env = this.#mediu(port)
    if (WINDOWS) {
      this.#proces = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(AICI, '..', 'stacheta', 'lansator-desktop.ps1'), '-Exe', exe, '-Argumente', argumente.join(' ')],
        { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', jurnal, jurnal], env: { ...env, STACHETA_PSMODULEPATH: env.PSModulePath ?? '<lipsa>' } })
    // Contul se ține în seiful sistemului; proba are seiful ei, în folderul ei, deschis cu o parolă fără valoare.
    } else this.#proces = spawn(UNELTE.dbus, ['--', 'sh', '-c', `${this.cont ? 'printf proba | gnome-keyring-daemon --unlock --components=secrets >/dev/null; ' : ''}exec "$0" "$@"`, exe, ...argumente], { cwd: path.dirname(exe), detached: true, stdio: ['ignore', jurnal, jurnal], env })
    this.pagina = new Pagina({ port, ecran: this.#ecran?.nume })
    try { await this.pagina.leaga(90_000, pas) } catch (cauza) {
      throw new Error(`${cauza.message}; aplicația a scris: ${this.motiv()}`)
    }
    return this.pagina
  }

  motiv() {
    const text = existsSync(this.jurnalApp) ? readFileSync(this.jurnalApp, 'utf8') : ''
    return /playlist_[a-z_]+/u.exec(text.slice(-4000))?.[0] ?? (text.trim().split('\n').at(-1) ?? '').slice(0, 200)
  }

  async opreste() {
    this.pagina?.inchide()
    const proces = this.#proces
    this.#proces = null
    if (!proces || proces.exitCode !== null) return
    // taskkill spune că a greșit și când un proces al aplicației s-a încheiat singur cât le oprea pe rând.
    if (WINDOWS) try { execFileSync('taskkill', ['/PID', String(this.#pid() ?? proces.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* o aplicație chiar rămasă pornită își ține profilul, iar pornirea următoare cade */ }
    else try {
      // Întâi numai aplicația, ca părintele ei s-o încheie: un proces rămas zombi pare încă viu și ține încuiat jurnalul agenților.
      const app = Number(execFileSync('pgrep', ['-P', String(proces.pid), '-n', '-x', 'Codevalanche'], { encoding: 'utf8' }).trim())
      process.kill(app, 'SIGTERM')
    } catch { /* aplicația s-a închis singură */ }
    await panaCand(() => proces.exitCode !== null || proces.signalCode !== null, 5000)
    // Browserul din fereastră se încheie după aplicație și își ține profilul până atunci; pornirea următoare ar fi refuzată.
    if (WINDOWS) await panaCand(() => !existsSync(path.join(this.live, 'webview2', 'main-studio', 'EBWebView', 'lockfile')), 15_000)
    const grup = semnal => { try { process.kill(-proces.pid, semnal); return true } catch { return false } }
    if (!WINDOWS && grup('SIGKILL')) await panaCand(() => !grup(0), 5000)
    // Portalul de documente al sesiunii lasă în urmă un folder montat, care nu s-ar putea șterge.
    if (!WINDOWS) try { execFileSync(UNELTE.fusermount, ['-uz', path.join(this.folder, 'run', 'doc')], { stdio: 'ignore' }) } catch { /* nu era montat */ }
  }

  #pid() { return Number([...readFileSync(this.jurnalApp, 'utf8').matchAll(/^PID (\d+)/gmu)].at(-1)?.[1]) || null }

  /** Procesul din care pornesc toate ale aplicației. */
  get pid() { return WINDOWS ? this.#pid() : this.#proces.pid }

  async inchide() { await this.opreste(); this.#ecran?.opreste(); this.#ecran = null }

  jurnal() { return readFileSync(path.join(this.agent, 'jurnal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(linie => JSON.parse(linie)) }
  comanda(nume, pornita = true) {
    const fisier = path.join(this.agent, 'comenzi', nume)
    if (pornita) writeFileSync(fisier, ''); else rmSync(fisier, { force: true })
  }
}
