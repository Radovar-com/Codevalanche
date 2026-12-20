// PROBA CHAT-RC (6 dec 2026) · candidatul intern chat-rc1 (bază: release 1.1.80, commit 55e6388995b7).
// Copiată și adaptată din E:\work\fixtures\mesaje\proba\proba-candidat-1178-6.spec.ts (Pasi, Culoar3, misiune, C0).
// Agenții sunt CLI-ul SIMULAT de misiuni al aplicației (culoarul 3, fără cont): DOVADĂ SINTETICĂ.
//
//   PROBA_SCENARIU=revenire  Coordonator + workerii „Alfa” (conversație lungă, >80 de intrări) și „Beta”. Panoul agentului e
//                            deschis prin CLIC pe rândul din bara laterală. Variante: r1 întoarcere sub 800 ms; r2 peste 1 s cu text
//                            nou cât lipsește și după întoarcere; r3 pagina cea mai nouă s-a mutat (aceeași lungime, alte mesaje);
//                            r4 panou îngust; r5 de la capăt; r6 derularea omului preia imediat; r7 după închiderea aplicației.
//                            Fiecare variantă: capturi PNG la repere + eșantion după fiecare
//                            cadru pictat: cheia conversației din panou, poziția mesajului reținut, data-transcript-restore și
//                            fiecare derulare programatică pe panou (scrollTop=, scrollTo, scrollBy, scrollIntoView).
//   PROBA_SCENARIU=ciorna    PREGĂTIT pentru a doua corecție (mesaj trimis care reapare în composer): trimis unui agent care lucrează,
//                            schimbat panoul, revenit; ciornă nouă scrisă înainte de confirmare; același text de două ori = două bule.
//   PROBA_SCENARIU=c0        C0 (scenariul d, în spirit neschimbat): chat, Coordonator (panoul principal) și worker (panoul agentului),
//                            repaus + lucru, gol -> text -> gol, tastatură/focus; lățimi normal / îngust / maximizat; selectorii de
//                            permisiuni numărați pe fiecare panou.
// Mascota (companion) e OPRITĂ în fiecare probă prin API-ul de setări al aplicației, cu dovada în pasi.jsonl (pasul „mascota-oprita”).
import { chromium, expect, test, type Browser, type Locator, type Page, type Route } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scenarioDocument, returnScenario, draftScenario, composerScenario, markers, missionScenarioId, missionRules } from './scenarii.mjs'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { verificaCiorna } from './livrare.mjs'
import { verificaCadre } from './cadre.mjs'
// Proba lucrează exclusiv cu profilul izolat al kitului.
import { cleanAppEnv } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, openConversation, response } from '../lib/user-journeys.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids'

type Scen = 'revenire' | 'ciorna' | 'c0'
const SCENARII: Scen[] = ['revenire', 'ciorna', 'c0']
const SCENARIU = (process.env.PROBA_SCENARIU ?? '').trim() as Scen
const out = process.env.STACHETA_REZULTATE!
const ETICHETA = process.env.PROBA_ETICHETA ?? `chatrc-${SCENARIU}`
const PROBA_DIR = import.meta.dirname
const RULARE = process.env.PROBA_RULARE || ETICHETA + '-' + randomUUID().slice(0, 8)
const VARIANTE = (process.env.PROBA_VARIANTE ?? '').split(',').map(x => x.trim()).filter(Boolean) // gol = toate
if (!SCENARII.includes(SCENARIU)) throw new Error('PROBA_SCENARIU trebuie să fie unul din ' + SCENARII.join(', '))
if (!out) throw new Error('Lipsește STACHETA_REZULTATE')
mkdirSync(out, { recursive: true })
const PASI_JSONL = path.join(out, 'pasi.jsonl')
const T0 = Date.now()
const s = (ms: number) => Math.round(ms / 100) / 10
const err = (c: unknown) => String(c instanceof Error ? c.message : c).replace(/\u001b\[[0-9;]*m/gu, '').split('\n')[0]!.slice(0, 400)
const rec = (pas: string, r: Record<string, unknown>) => appendFileSync(PASI_JSONL, JSON.stringify({ rulare: RULARE, scenariu: SCENARIU, pas, t: s(Date.now() - T0), ...r }) + '\n')
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
const asteapta = (fn: () => Promise<boolean>, ms: number, intervale = [100, 250]) => expect.poll(async () => { try { return await fn() } catch { return false } }, { timeout: ms, intervals: intervale }).toBe(true).then(() => true, () => false)
const vrea = (v: string) => !VARIANTE.length || VARIANTE.includes(v)

const TOATE_R = ['r1-rapid-sub-800ms', 'r2-peste-1s-text-nou', 'r3-pagina-mutata', 'r4-panou-ingust', 'r5-de-la-capat', 'r6-derularea-omului-preia', 'r7-dupa-repornire']
export const OBLIGATORII: Record<Scen, string[]> = {
  revenire: ['mascota-oprita', 'r-pregatire', ...TOATE_R.filter(vrea)],
  ciorna: ['mascota-oprita', 'k1-trimis-schimbat-revenit', 'k2-ciorna-noua-inainte-de-confirmare', 'k3-acelasi-text-de-doua-ori'],
  c0: ['mascota-oprita', 'd-chat-repaus', 'd-chat-lucru', 'c0-latimi', 'c0-coordonator-lucru', 'c0-permisiuni', 'd-tastatura-focus'],
}

// ---- registrul strict (același contract ca proba Coordonator) -------------------------------------------------
class Pasi {
  readonly ok = new Map<string, boolean>(); primaCauza: string | null = null
  constructor(private readonly shot: (n: string) => Promise<unknown>) {}
  async pregatire(pas: string, fn: () => Promise<Record<string, unknown> | void>) {
    try { rec(pas, { ok: true, ...((await fn()) ?? {}) }); return true }
    catch (c) { rec(pas, { ok: false, eroare: err(c) }); this.primaCauza ??= `${pas}: ${err(c)}`; await this.shot('eroare-' + pas); return false }
  }
  async pas(pas: string, depinde: string[], fn: () => Promise<Record<string, unknown> & { ok: boolean }>, bugetMs = 6 * 60_000) {
    const lipsa = depinde.filter(d => this.ok.get(d) !== true)
    if (lipsa.length) { rec(pas, { ok: false, stare: 'neexecutat', depinde: lipsa, ...(this.primaCauza ? { cauza: this.primaCauza } : {}) }); this.ok.set(pas, false); return null }
    let timer: NodeJS.Timeout | undefined
    const corp = fn(); corp.catch(() => undefined)
    try {
      const r = await Promise.race([corp, new Promise<never>((_, nu) => { timer = setTimeout(() => nu(new Error(`timp expirat (${bugetMs / 1000} s)`)), bugetMs) })])
      const ok = r.ok === true; rec(pas, { ...r, ok }); this.ok.set(pas, ok)
      if (!ok) { this.primaCauza ??= `${pas}: ${String(r.motiv ?? 'verificare falsă')}`; await this.shot('rosu-' + pas) }
      return r
    } catch (c) { rec(pas, { ok: false, eroare: err(c) }); this.ok.set(pas, false); this.primaCauza ??= `${pas}: ${err(c)}`; await this.shot('eroare-' + pas); return null }
    finally { clearTimeout(timer) }
  }
  inchide() {
    const scrise = new Set(readFileSync(PASI_JSONL, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).pas))
    for (const p of OBLIGATORII[SCENARIU]) if (!scrise.has(p)) rec(p, { ok: false, stare: 'neexecutat', cauza: this.primaCauza ?? 'testul s-a oprit înainte' })
  }
}

class Capturi {
  private page: Page | null = null
  private nume = ''
  private fisiere: string[] = []
  readonly serii: { nume: string; ok: boolean; fisiere: string[] }[] = []
  async porneste(page: Page, nume: string) {
    if (this.page) this.opreste()
    this.page = page; this.nume = nume; this.fisiere = []
    await this.cadru('inainte')
  }
  async cadru(faza: string) {
    if (!this.page) return
    const file = path.join(out, this.nume + '-' + faza + '.png')
    await this.page.screenshot({path:file,timeout:5000})
    this.fisiere.push(file)
  }
  opreste() { this.page = null }
  async inchide() {
    await this.cadru('dupa')
    this.opreste()
    const result = {nume:this.nume,ok:this.fisiere.length>=2,fisiere:this.fisiere.slice()}
    this.serii.push(result)
    return result
  }
}

// ---- culoarul 3 cu misiuni simulate (ca în proba-candidat-1178-6.spec.ts) -------------------------------------
const PORT = 49223 /* culoarul 3 cere 49220+3 */, PROFILE = 'creator-desktop-test-3'
class Culoar3 {
  child: ChildProcess | null = null; pid = 0; browser: Browser | null = null; page!: Page; runId = ''
  readonly profileRoot = path.join(process.env.STACHETA_APPDATA!, PROFILE)
  readonly pids: number[] = []
  constructor(readonly scenariu: string, readonly workers: unknown[], readonly rules: unknown[]) {}
  isRunning() { return !!this.child && this.child.exitCode === null }
  async start() {
    this.runId ||= process.env.PROBA_RULARE ?? 'chrc' + randomUUID().replace(/-/gu, '').slice(0, 16)
    const dir = path.join(this.profileRoot, 'control', 'missions-cli', this.runId, this.scenariu)
    mkdirSync(dir, { recursive: true })
    const fis = path.join(dir, 'scenario.json')
    if (!existsSync(fis)) writeFileSync(fis, JSON.stringify(scenarioDocument(this.runId, this.scenariu, this.workers, this.rules)) + '\n')
    const args = ['--test-mode', '--test-run-id=' + this.runId, '--test-lane=3', '--test-cdp-port=' + PORT, '--test-missions=' + this.scenariu]
    const lansator = fileURLToPath(new URL('../stacheta/lansator-desktop.ps1', import.meta.url))
    const env: NodeJS.ProcessEnv = { ...cleanAppEnv(), APPDATA: process.env.STACHETA_APPDATA! }
    const started = Date.now()
    this.pid = 0
    this.child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', lansator, '-Exe', process.env.STACHETA_EXE!, '-Argumente', args.join(' ')],
      { cwd: path.dirname(process.env.STACHETA_EXE!), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, STACHETA_PSMODULEPATH: env.PSModulePath ?? '<lipsa>' } })
    let errTxt = ''; this.child.stderr?.on('data', c => { errTxt = (errTxt + String(c)).slice(-2000) })
    let o = ''; this.child.stdout?.on('data', c => { o += String(c); const m = o.match(/PID (\d+)/u); if (m && !this.pid) { this.pid = Number(m[1]); this.pids.push(this.pid) } })
    const sessionPath = path.join(this.profileRoot, 'control', 'session.json')
    const deadline = Date.now() + 90_000
    for (let ready = false; !ready;) {
      if (Date.now() > deadline || !this.isRunning()) throw new Error(`culoarul 3 nu a pornit în 90 s (${errTxt.match(/playlist_[a-z_]+/u)?.[0] ?? errTxt.slice(-200)})`)
      try { const x = JSON.parse(await readFile(sessionPath, 'utf8')); ready = !!this.pid && x.pid === this.pid && x.runId === this.runId && (await stat(sessionPath)).mtimeMs >= started - 1000 } catch { /* */ }
      if (!ready) await pause(150)
    }
    for (;;) { if (Date.now() > deadline) throw new Error('CDP mut'); try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break } catch { /* */ } await pause(150) }
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    this.page = undefined as any
    while (!this.page && Date.now() < deadline) {
      for (const p of this.pagini()) {
        const pl = await p.evaluate(() => (window as any).__CODEVALANCHE_PLAYLIST__ === true ? (window as any).__TAURI_INTERNALS__.invoke('playlist_health') : null).catch(() => null)
        if (pl?.runId === this.runId && pl?.profile === PROFILE) { this.page = p; break }
      }
      if (!this.page) await pause(200)
    }
    if (!this.page) throw new Error('pagina culoarului 3 nu a apărut')
  }
  async pulse() { return this.page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke('playlist_health')) }
  pagini() { return this.browser?.contexts().flatMap(c => c.pages()) ?? [] }
  async stop() {
    if (!this.isRunning()) return
    await this.page?.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke('window_close')).catch(() => undefined)
    for (const end = Date.now() + 30_000; this.isRunning() && Date.now() < end;) await pause(200)
    await this.browser?.close().catch(() => undefined)
    // doar PID-ul pornit de noi (niciodată după nume de imagine)
    if (this.isRunning()) { try { if (this.pid) process.kill(this.pid) } catch { /* */ } this.child?.kill() }
    this.page = undefined as any; this.browser = null
  }
  async restart() { await this.stop(); await this.start() }
}

// ---- mascota oprită (companion.enabled=false) prin PUT-ul validat al setărilor ----------------------------------
async function oprestMascota(app: Culoar3) {
  const r = await app.page.evaluate(async () => {
    const url = '/api/codevalanche-desktop/settings'
    const citeste = async () => { const x = await fetch(url, { cache: 'no-store', credentials: 'same-origin' }); return { status: x.status, d: await x.json().catch(() => null) as any } }
    const a = await citeste()
    const inainte = a.d?.settings?.companion?.enabled ?? null
    let put: number | null = null, putEroare: string | null = null
    if (a.d?.settings && inainte !== false) {
      const doc = { ...a.d.settings, companion: { ...(a.d.settings.companion ?? {}), enabled: false } }
      const x = await fetch(url, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/json', ...(a.d.revision ? { 'x-codevalanche-settings-revision': a.d.revision } : {}) }, body: JSON.stringify(doc) })
      put = x.status; if (!x.ok) putEroare = (await x.text().catch(() => '')).slice(0, 300)
    }
    const b = await citeste()
    return { inainte, put, putEroare, dupa: b.d?.settings?.companion?.enabled ?? null, get: b.status }
  })
  await app.page.reload(); await app.page.waitForLoadState('domcontentloaded').catch(() => undefined)
  await pause(1500)
  const peEcran = await app.page.locator('[data-testid="codevalanche-companion-pet"]').count()
  return { ...r, mascotaPeEcran: peEcran, ok: r.dupa === false && peEcran === 0 }
}
async function mascotaPeEcran(p: Page) { return p.locator('[data-testid="codevalanche-companion-pet"]').count().catch(() => -1) }

// ---- misiunea simulată (aceeași ca în proba-candidat) ----------------------------------------------------------
async function misiune(app: Culoar3, cod: string) {
  const name = `CHRC ${cod} ${randomUUID().slice(0, 6)}`
  const rootDir = path.join(app.profileRoot, 'live', 'projects', name.replace(/\s+/gu, '-'))
  mkdirSync(rootDir, { recursive: true })
  const created = await api(app as any, '/api/codevalanche/workspaces', 'POST', { name, rootDir, startRequestId: `csr_chrc_${randomUUID().slice(0, 8)}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '' })
  const wid = created.workspace.id as string
  const conv = (await api(app as any, `/api/codevalanche/workspaces/${encodeURIComponent(wid)}/conversations`, 'POST', { coordinator: true, modelId: 'codex:playlist-missions' })).conversation
  const r = await response(app as any, `/api/codevalanche/workspaces/${encodeURIComponent(wid)}/projects`, 'POST', { action: 'open_coordinator', conversationId: conv.id })
  if (!r.ok) throw new Error(`open_coordinator respins: ${r.status} ${r.data?.error ?? ''}`)
  const ws = { id: wid, conversationId: conv.id, rootDir: created.workspace.rootDir as string }
  const overview = async () => { const x = await response(app as any, `/api/codevalanche/workspaces/${encodeURIComponent(wid)}/projects?view=overview`); if (!x.ok) throw new Error(`overview ${x.status}`); return x.data.view as any }
  return { ws, overview }
}
type Worker = { title: string; instructions: string }
type Regula = { contains: string; mode: string; text?: string }
async function porneste(umbra: { c3?: Culoar3 }, pasi: Pasi, workers: Worker[], reguli: Regula[], cod: string) {
  const c3 = new Culoar3(missionScenarioId, workers, missionRules(reguli))
  umbra.c3 = c3
  await c3.start(); await enterGuest(c3 as any)
  await pasi.pregatire('mascota-oprita', async () => { const r = await oprestMascota(c3); if (!r.ok) throw new Error('mascota nu s-a oprit: ' + JSON.stringify(r)); return r })
  const m = await misiune(c3, cod)
  await openConversation(c3 as any, m.ws as any)
  // Delegarea din composerul Coordonatorului (Enter), ca omul.
  const inp = composerInput(c3 as any).first(); await inp.click(); await inp.fill('Run QA_DELEGATE_T409 with its declared workers.'); await c3.page.keyboard.press('Enter')
  const toti = await asteapta(async () => ((await m.overview()).tasks ?? []).length === workers.length, 120_000, [500, 1000])
  if (!toti) throw new Error(`nu pornesc cei ${workers.length} workeri: ${JSON.stringify(((await m.overview().catch(() => ({ tasks: [] }))).tasks ?? []).map((t: any) => `${t.title}:${t.state}`))}`)
  const t = async (titlu: string) => ((await m.overview()).tasks ?? []).find((x: any) => x.title === titlu)
  return { c3, ...m, t }
}

// ---- panoul agentului: deschis din bara laterală, ca omul --------------------------------------------------------
const PANOU = '[data-testid="project-worker-panel"]'
const randLateral = (p: Page, titlu: string) => p.locator('[data-testid="sidebar-project-tasks"] [data-testid="sidebar-card-title"]').filter({ hasText: new RegExp(`^\\s*${titlu}\\s*$`, 'u') }).first()
async function cheiePanou(p: Page) {
  return p.evaluate(sel => document.querySelector(sel)?.querySelector('[data-testid="codevalanche-deferred-chat-transcript"]')?.getAttribute('data-conversation-key') ?? null, PANOU)
}
async function observaPanou(p: Page, cheie: string, termen: number) {
  let observat: { cheie: string | null; mesaje: number } | null = null
  if (!await asteapta(async () => {
    observat = await p.evaluate(sel => {
      const panou = document.querySelector(sel)
      const transcript = panou?.querySelector('[data-testid="codevalanche-deferred-chat-transcript"]')
      const mesaje = panou?.querySelectorAll('[data-message-id],[data-testid="coordinator-task-hero"]').length ?? 0
      return { cheie: transcript?.getAttribute('data-conversation-key') ?? null, mesaje }
    }, PANOU)
    return observat.cheie === cheie && observat.mesaje > 0
  }, termen, [15, 30])) throw new Error(`Conversația ${cheie} nu a fost observată în panou: ${JSON.stringify(observat)}`)
  return observat!
}
async function deschideDinLateral(p: Page, titlu: string, cheie: string, termen = 30_000) {
  const r = randLateral(p, titlu)
  if (!(await r.isVisible().catch(() => false))) {
    // grupuri strânse / „Closed” — le deschide ca omul
    for (const b of await p.locator('[data-testid="sidebar-project-tasks"] [data-testid$="-toggle"][aria-expanded="false"]').all()) await b.click().catch(() => undefined)
  }
  await r.click()
  return observaPanou(p, cheie, termen)
}

// Instrumentarea paginii: ceas desenat de la clic, eșantion după fiecare cadru pictat, derulările programatice din panou.
async function instrumenteaza(p: Page) {
  await p.evaluate((PANOU) => {
    const w = window as any
    if (w.__proba?.instalat) return
    const P: any = w.__proba = { instalat: true, rec: false, armat: false, t0: null, cadre: [], scrieri: [], om: [], ancora: null, eticheta: '' }
    const ep = () => performance.timeOrigin + performance.now()
    const panou = () => document.querySelector(PANOU) as HTMLElement | null
    P.scroller = () => {
      const pn = panou(); const b = pn?.querySelector('[data-testid="codevalanche-deferred-chat-transcript"]') as HTMLElement | null
      const sc = b?.closest('.overflow-auto') as HTMLElement | null
      return { pn, b, sc: sc && pn?.contains(sc) ? sc : null }
    }
    P.loc = () => {
      const { pn, b, sc } = P.scroller()
      if (!sc) return { cheie: b?.getAttribute('data-conversation-key') ?? null, sc: false, panou: !!pn, incarcare: !!pn?.querySelector('[role="status"],[aria-busy="true"]') }
      const top = sc.getBoundingClientRect().top
      const msgs = Array.from(sc.querySelectorAll('[data-message-id]')) as HTMLElement[]
      const prim = msgs.find(el => el.getBoundingClientRect().bottom > top + 1) ?? null
      const anc = P.ancora ? msgs.find(el => el.dataset.messageId === P.ancora) ?? null : null
      return {
        cheie: b?.getAttribute('data-conversation-key') ?? null, sc: true, n: msgs.length,
        off: anc ? Math.round(anc.getBoundingClientRect().top - top) : null,
        dfb: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight), st: Math.round(sc.scrollTop), ch: sc.clientHeight, sh: sc.scrollHeight,
        restore: sc.dataset.transcriptRestore ?? null, topId: prim?.dataset.messageId ?? null, topOff: prim ? Math.round(prim.getBoundingClientRect().top - top) : null,
        jump: !!pn?.querySelector('[data-testid="studio-chat-scroll-to-latest"]'), nou: pn?.querySelector('[data-testid="studio-chat-scroll-to-latest"]')?.getAttribute('data-new-below') ?? null,
        total: b?.getAttribute('data-transcript-total-turns') ?? null, colaps: b?.getAttribute('data-transcript-collapsed-turns') ?? null, vis: document.visibilityState,
      }
    }
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
    const nota = (el: Element, fel: string, v: unknown) => {
      if (!P.rec) return
      const pn = panou(); if (!pn || !pn.contains(el)) return
      const { sc } = P.scroller()
      let inainte: number | null = null; try { inainte = sc ? Math.round(desc.get!.call(sc)) : null } catch { /* */ }
      P.scrieri.push({ e: ep(), fel, v: typeof v === 'object' ? JSON.stringify(v)?.slice(0, 120) : v, peScroller: el === sc, stInainte: inainte, stiva: (new Error().stack ?? '').split('\n').slice(3, 6).map(x => x.trim()).join(' | ').slice(0, 260) })
    }
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get() { return desc.get!.call(this) }, set(v) { nota(this, 'scrollTop=', v); desc.set!.call(this, v) } })
    for (const m of ['scrollTo', 'scrollBy', 'scrollIntoView'] as const) {
      const o = (Element.prototype as any)[m]
      ;(Element.prototype as any)[m] = function (this: Element, ...a: unknown[]) { nota(this, m, a[0] ?? null); return o.apply(this, a) }
    }
    addEventListener('wheel', e => { if (P.rec) P.om.push({ e: ep(), fel: 'wheel', dy: (e as WheelEvent).deltaY }) }, { capture: true, passive: true })
    addEventListener('keydown', e => { if (P.rec) P.om.push({ e: ep(), fel: 'key', k: (e as KeyboardEvent).key }) }, true)
    addEventListener('click', () => { if (P.armat) { P.t0 = ep(); P.armat = false } if (P.rec) P.om.push({ e: ep(), fel: 'click' }) }, true)
    // Ceasul probei, desenat peste aplicație (pointer-events: none), ca să se vadă timpul pe fiecare cadru din capturi.
    const ceas = document.createElement('div'); ceas.id = '__proba-ceas'
    ceas.setAttribute('style', 'position:fixed;left:50%;bottom:4px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;font:600 12px Consolas,monospace;background:rgba(0,0,0,.78);color:#ffd400;padding:2px 6px;border-radius:3px;display:none')
    document.documentElement.appendChild(ceas)
    const scrieCeas = () => { if (!P.rec) { ceas.style.display = 'none'; return } ceas.style.display = 'block'; ceas.textContent = `PROBA ${P.eticheta}  ${P.t0 === null ? 'inainte de clic' : 't=+' + Math.round(ep() - P.t0) + ' ms'}` }
    const mc = new MessageChannel()
    mc.port1.onmessage = () => { if (P.rec) P.cadre.push({ e: ep(), src: 'f', ...P.loc() }) } // după pictarea cadrului
    const tic = () => { if (!P.rec) return; scrieCeas(); mc.port2.postMessage(0); if (ep() < P.pana) requestAnimationFrame(tic); else P.rec = false }
    P.armeaza = () => { P.armat = true }
    P.porneste = (ancora: string | null, eticheta: string, ms: number, armat = true) => {
      P.cadre = []; P.scrieri = []; P.om = []; P.ancora = ancora; P.eticheta = eticheta; P.t0 = null; P.armat = armat; P.rec = true; P.pana = ep() + ms
      clearInterval(P.iv); P.iv = setInterval(() => { if (P.rec) P.cadre.push({ e: ep(), src: 'i', ...P.loc() }); else clearInterval(P.iv) }, 16)
      requestAnimationFrame(tic)
    }
    P.opreste = () => { P.rec = false; clearInterval(P.iv); ceas.style.display = 'none'; return { t0: P.t0, cadre: P.cadre, scrieri: P.scrieri, om: P.om } }
  }, PANOU)
}
async function loc(p: Page) { return p.evaluate(() => (window as any).__proba.loc()) as Promise<any> }
async function scrollerCentru(p: Page) {
  const bb = await p.evaluate(() => { const { sc } = (window as any).__proba.scroller(); if (!sc) return null; const r = sc.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })
  if (!bb) throw new Error('panoul nu are zonă de derulare')
  return bb
}
let ultimaRotita = 0
async function rotita(p: Page, dy: number, pasi: number, pauza = 40) {
  const c = await scrollerCentru(p); await p.mouse.move(c.x, c.y)
  for (let i = 0; i < pasi; i++) { await p.mouse.wheel(0, dy); ultimaRotita = Date.now(); await pause(pauza) }
}
async function stabil(p: Page, max = 3000) {
  let a = await loc(p)
  for (const end = Date.now() + max; Date.now() < end;) { await pause(90); const b = await loc(p); if (b.cheie === a.cheie && b.st === a.st && b.topOff === a.topOff && b.sh === a.sh) return b; a = b }
  return a
}

// ---- conversația lungă: cererea composerului, prinsă o dată și reluată cu alt text (aceeași cale HTTP a aplicației) ----
type Captura = { body: any; prompt: string }
function prindeCererea(p: Page) {
  const prinse: Captura[] = []
  p.on('request', r => {
    try {
      if (r.method() !== 'POST' || new URL(r.url()).pathname !== '/api/codevalanche-desktop/agent/runs') return
      const body = JSON.parse(r.postData() ?? 'null'); if (!body) return
      const prompt = body.acceptedPrompt ?? body.send?.toolInput?.displayPrompt ?? body.send?.toolInput?.prompt ?? body.workspace?.queueRequest?.displayPrompt
      if (typeof prompt === 'string') prinse.push({ body, prompt })
    } catch { /* */ }
  })
  return prinse
}
function reiaCererea(c: Captura, text: string) {
  const vechi = new Map<string, string>()
  const nou = (x: string) => {
    if (vechi.has(x)) return vechi.get(x)!
    let y = x.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, () => randomUUID())
    if (y === x) y = x.replace(/[0-9a-z]{8,}$/iu, m => randomUUID().replace(/-/gu, '').slice(0, m.length).padEnd(m.length, '0'))
    vechi.set(x, y); return y
  }
  const ids = [c.body.id, c.body.admissionKey, c.body.incidentId].filter((x): x is string => typeof x === 'string' && x.length > 0)
  for (const x of ids) nou(x)
  const acum = new Date().toISOString()
  const walk = (v: any): any => {
    if (typeof v === 'string') { if (c.prompt.length > 8 && v.includes(c.prompt)) return v.split(c.prompt).join(text); if (vechi.has(v)) return vechi.get(v); if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/u.test(v)) return acum; return v }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  return walk(c.body)
}
async function raport(app: Culoar3, wid: string, cid: string) {
  const r = await response(app as any, `/api/codevalanche/workspaces/${encodeURIComponent(wid)}/conversations/${encodeURIComponent(cid)}/report`)
  if (!r.ok) throw new Error('raport ' + r.status)
  return r.data.report as { entries: any[]; entryTotal?: number }
}
async function totalIntrari(app: Culoar3, wid: string, cid: string) { const r = await raport(app, wid, cid); return r.entryTotal ?? r.entries.length }
/** O tură nouă la agent, pe calea HTTP a composerului; așteaptă răspunsul lui (marcajul). */
async function turaNoua(app: Culoar3, c: Captura, wid: string, cid: string, text: string, marcaj: string, termen = 60_000) {
  const inainte = await totalIntrari(app, wid, cid)
  const eticheta = text.split(' ').slice(0, 2).join(' ') // ex. „QA_ALFA_PAS ALFA-07”
  const r = await response(app as any, '/api/codevalanche-desktop/agent/runs', 'POST', reiaCererea(c, text))
  if (!r.ok || r.data?.ok === false) throw new Error(`tura reluată refuzată: ${r.status} ${JSON.stringify(r.data)?.slice(0, 300)}`)
  const gata = await asteapta(async () => {
    const rp = await raport(app, wid, cid)
    const i = rp.entries.findIndex(e => JSON.stringify(e).includes(eticheta + ' '))
    return i >= 0 && rp.entries.slice(i + 1).some(e => JSON.stringify(e).includes(marcaj)) && JSON.stringify(rp.entries.at(-1) ?? {}).includes(marcaj)
  }, termen, [300, 600])
  if (!gata) throw new Error(`tura „${text.slice(0, 40)}” nu s-a încheiat în ${termen / 1000} s`)
  return { inainte, dupa: await totalIntrari(app, wid, cid), runId: r.data?.state?.runId ?? r.data?.runId ?? null }
}

// ================================================================================================================
// REVENIRE · panoul agentului ține locul cititorului
// ================================================================================================================


const mesajA = (n: number) => `QA_ALFA_PAS ALFA-${String(n).padStart(2, '0')} ` + `Message ${n} to Alfa: ${['read the panel', 'check the scroller', 'report the place', 'look at the anchor', 'keep the passage'][n % 5]} and answer with your long paragraph. `.repeat(2 + (n % 3))

type Esantion = { e: number; src: string; cheie: string | null; sc: boolean; n?: number; off?: number | null; dfb?: number; st?: number; restore?: string | null; topId?: string | null; topOff?: number | null; jump?: boolean; nou?: string | null; vis?: string }

/** Analiza unei înregistrări: de la primul cadru cu mesajele lui Alfa, ancora rămâne la ±1 px și nu apare altă conversație. */
function analiza(inreg: { t0: number | null; cadre: Esantion[]; scrieri: any[]; om: any[] }, cheieA: string, cheieB: string, plecare: { topId: string; topOff: number } | null, capat: boolean) {
  const f = inreg.cadre.filter(c => c.src === 'f')
  const sursa = f.length >= 10 ? 'f' : 'i'
  const cadre = inreg.cadre.filter(c => c.src === sursa)
  const t0 = inreg.t0 ?? cadre[0]?.e ?? 0
  const rel = (e: number) => Math.round(e - t0)
  const primA = cadre.findIndex(c => c.e >= t0 && c.cheie === cheieA && (c.n ?? 0) > 0)
  const dupa = primA >= 0 ? cadre.slice(primA) : []
  const alta = dupa.filter(c => c.cheie !== cheieA)
  const beta = dupa.filter(c => c.cheie === cheieB)
  const departe = plecare && !capat ? dupa.filter(c => c.off === null || c.off === undefined || Math.abs(c.off - plecare.topOff) > 1) : []
  const necapat = capat ? dupa.filter(c => (c.dfb ?? 99) > 2) : []
  const offs = dupa.map(c => c.off).filter((x): x is number => typeof x === 'number')
  const restaurari = [...new Set(dupa.map(c => c.restore ?? 'null'))]
  const scrieriPeScroller = inreg.scrieri.filter(w => w.peScroller || w.fel === 'scrollIntoView').map(w => ({ t: rel(w.e), fel: w.fel, v: w.v, stInainte: w.stInainte, stiva: w.stiva }))
  const prim = dupa[0]
  const rez = {
    sursaEsantion: sursa, cadreTotal: cadre.length, cadreDupaClic: cadre.filter(c => c.e >= t0).length,
    cadreBetaInainteDeAlfa: primA >= 0 ? cadre.slice(0, primA).filter(c => c.e >= t0 && c.cheie === cheieB).length : null,
    primulCadruAlfaMs: prim ? rel(prim.e) : null,
    primulCadru: prim ? { cheie: prim.cheie, off: prim.off, dfb: prim.dfb, restore: prim.restore, topId: prim.topId, topOff: prim.topOff } : null,
    ultimulCadru: dupa.at(-1) ? { t: rel(dupa.at(-1)!.e), off: dupa.at(-1)!.off, dfb: dupa.at(-1)!.dfb, restore: dupa.at(-1)!.restore, jump: dupa.at(-1)!.jump, nou: dupa.at(-1)!.nou, topId: dupa.at(-1)!.topId } : null,
    cadreDupaPrimulAlfa: dupa.length, cadreAltaConversatie: alta.length, cadreBeta: beta.length,
    cadreDepartePeste1px: departe.length, primeleDeparte: departe.slice(0, 6).map(c => ({ t: rel(c.e), off: c.off, dfb: c.dfb, restore: c.restore, topId: c.topId })),
    offMin: offs.length ? Math.min(...offs) : null, offMax: offs.length ? Math.max(...offs) : null,
    cadreNuLaCapat: necapat.length, dfbMax: dupa.length ? Math.max(...dupa.map(c => c.dfb ?? 0)) : null,
    stariRestaurare: restaurari, derulariProgramatice: scrieriPeScroller.length, primeleDerulari: scrieriPeScroller.slice(0, 12),
    vizibilitate: [...new Set(cadre.map(c => c.vis))],
  }
  const roata = inreg.om.find(event => event.fel === 'wheel' && inreg.t0 !== null && event.e >= inreg.t0)?.e ?? null
  const ok = verificaCadre({t0:inreg.t0,cadre:inreg.cadre,cheie:cheieA,ancora:plecare?.topOff,capat,roata})
  return { ok, ...rez }
}
function scrieCadre(nume: string, inreg: { t0: number | null; cadre: Esantion[]; scrieri: any[]; om: any[] }) {
  const t0 = inreg.t0 ?? 0
  writeFileSync(path.join(out, `esantioane-${nume}.json`), JSON.stringify({ t0Epoch: inreg.t0, om: inreg.om.map(x => ({ ...x, t: Math.round(x.e - t0) })), scrieri: inreg.scrieri.map(x => ({ ...x, t: Math.round(x.e - t0) })), cadre: inreg.cadre.map(c => ({ t: Math.round(c.e - t0), ...c })) }))
  const csv = ['msDeLaClic,sursa,cheie,nMesaje,offAncora,dfb,scrollTop,restore,topId,topOff,butonSalt']
  for (const c of inreg.cadre.filter(c => c.src === 'f')) csv.push([Math.round(c.e - t0), c.src, c.cheie ?? '', c.n ?? '', c.off ?? '', c.dfb ?? '', c.st ?? '', c.restore ?? '', c.topId ?? '', c.topOff ?? '', c.jump ? 1 : 0].join(','))
  writeFileSync(path.join(out, `esantioane-${nume}.csv`), csv.join('\n') + '\n')
}

async function scenariuRevenire(pasi: Pasi, capturi: Capturi, umbra: { c3?: Culoar3 }) {
  const m = await porneste(umbra, pasi, returnScenario.workers, returnScenario.rules, returnScenario.code)
  const { c3, ws } = m
  let p = c3.page
  const prinse = prindeCererea(p)
  const ctx: any = {}
  await pasi.pas('r-pregatire', [], async () => {
    if (!(await asteapta(async () => !!(await m.t('Alfa'))?.conversationId && !!(await m.t('Beta'))?.conversationId, 60_000, [500, 1000]))) throw new Error('workerii nu au conversație')
    const A = (await m.t('Alfa')).conversationId as string, B = (await m.t('Beta')).conversationId as string
    for (const [titlu, cid, marcaj] of [['Alfa', A, markers.long], ['Beta', B, markers.normal]]) {
      const ok = await asteapta(async () => JSON.stringify((await raport(c3, ws.id, cid!)).entries).includes(marcaj!), 90_000, [500, 1000])
      if (!ok) throw new Error(`${titlu} nu a răspuns la prima tură: ${(await m.t(titlu!))?.state}`)
    }
    await pause(1500)
    ctx.A = A; ctx.B = B; ctx.kA = A; ctx.kB = B
    await instrumenteaza(p)
    await deschideDinLateral(p, 'Alfa', ctx.kA)
    // primul mesaj către Alfa: din composerul panoului (Enter), ca omul; cererea lui e prinsă pentru turele următoare
    const inp = p.locator(PANOU).getByTestId(ids.composer).locator('textarea').first()
    await inp.click(); await inp.fill(mesajA(1)); await p.keyboard.press('Enter')
    if (!(await asteapta(async () => prinse.length > 0, 20_000))) throw new Error('cererea composerului (POST /api/codevalanche-desktop/agent/runs) nu a fost văzută')
    if (!(await asteapta(async () => JSON.stringify((await raport(c3, ws.id, A)).entries.at(-1) ?? {}).includes(markers.normal) && (await raport(c3, ws.id, A)).entries.some(e => JSON.stringify(e).includes('ALFA-01')), 60_000, [400, 800]))) throw new Error('Alfa nu a răspuns la primul mesaj')
    ctx.captura = prinse[0]
    let n = 2
    for (; n <= 70 && (await totalIntrari(c3, ws.id, A)) < 104; n++) await turaNoua(c3, ctx.captura, ws.id, A, mesajA(n), markers.normal)
    ctx.nA = n

    const rA = await raport(c3, ws.id, A), rB = await raport(c3, ws.id, B)
    // panoul: Alfa la capăt, apoi Beta, apoi Alfa (stare de pornire curată)
    await deschideDinLateral(p, 'Beta', ctx.kB); await deschideDinLateral(p, 'Alfa', ctx.kA); await stabil(p)
    const l = await loc(p)
    const ok = (rA.entryTotal ?? 0) > 80 && l.sh > l.ch * 4
    return { ok, motiv: ok ? undefined : `Alfa nu e destul de lungă: entryTotal=${rA.entryTotal} pagina=${rA.entries.length} sh=${l.sh} ch=${l.ch}`,
      alfa: { conversationId: A, entryTotal: rA.entryTotal, pagina: rA.entries.length, ture: ctx.nA - 1 }, beta: { conversationId: B, entryTotal: rB.entryTotal, pagina: rB.entries.length },
      panou: l, cerereComposer: { cheiCorp: Object.keys(ctx.captura.body), prompt: ctx.captura.prompt.slice(0, 60) }, mascotaPeEcran: await mascotaPeEcran(p) }
  }, 20 * 60_000)

  let turaExtra = 100
  const inregistreaza = async (nume: string, ancora: string | null, ms: number, armat = true) => {
    await instrumenteaza(p)
    await capturi.porneste(p, nume)
    await p.evaluate(({ a, n, ms, armat }) => (window as any).__proba.porneste(a, n, ms, armat), { a: ancora, n: nume, ms, armat })
    if (armat) await pause(120)
  }
  const termina = async (nume: string) => {
    const inreg = await p.evaluate(() => (window as any).__proba.opreste()) as any
    const f = await capturi.inchide()
    scrieCadre(nume, inreg)
    return { inreg, capturiSerii: f }
  }
  /** Urcă la mijlocul conversației cu rotița; întoarce locul reținut. */
  const laMijloc = async (urcare = 1800) => {
    await deschideDinLateral(p, 'Alfa', ctx.kA); await stabil(p)
    await rotita(p, 600, 20, 20); await stabil(p, 1500) // întâi la capăt
    await rotita(p, -300, Math.round(urcare / 300)); return stabil(p, 1500)
  }
  const varianta = async (nume: string, opt: { urcare?: number; capat?: boolean; asteaptaMs: number; tureCatLipseste?: number | 'pagina'; textDupa?: boolean; manual?: boolean; inainteDeClic?: () => Promise<void> }) => {
    let plecare: any
    if (opt.capat) { await deschideDinLateral(p, 'Alfa', ctx.kA); await rotita(p, 800, 25, 15); plecare = await stabil(p, 1500) }
    else plecare = await laMijloc(opt.urcare)
    const tRotita = ultimaRotita
    if (!plecare.topId || plecare.topOff === null) throw new Error('nu am un mesaj sus în panou: ' + JSON.stringify(plecare))
    if (opt.capat && !(Math.abs(plecare.dfb) <= 2)) throw new Error('cititorul nu urmărea finalul înainte de plecare')
    if (!opt.capat && plecare.dfb < 600) throw new Error('cititorul nu e sus în conversație: ' + JSON.stringify(plecare))
    let ture = 0
    let indexAncora: number | null = null
    const pozitieAncora = (entries: { id: string }[]) => entries.findIndex(e =>
      plecare.topId === e.id || String(plecare.topId).endsWith(String(e.id)) || String(e.id).endsWith(String(plecare.topId)))
    if (opt.tureCatLipseste === 'pagina') {
      const rp = await raport(c3, ws.id, ctx.A)
      indexAncora = pozitieAncora(rp.entries)
      if (indexAncora < 0) throw new Error('Pasajul ales nu se află în pagina inițială a transcriptului')
      ture = Math.floor(indexAncora / 2) + 2
    } else ture = opt.tureCatLipseste ?? 0
    const durata = opt.textDupa || opt.manual ? 85_000 : 24_000
    const rapid = opt.asteaptaMs <= 0
    // varianta rapidă: capturile și eșantionul pornesc ÎNAINTE de clicul pe Beta (ca întoarcerea să încapă sub 800 ms); ceasul pornește la clicul pe Alfa
    if (rapid) await inregistreaza(nume, opt.capat ? null : plecare.topId, durata, false)
    // pleacă pe Beta
    await randLateral(p, 'Beta').click()
    const tBeta = Date.now()
    const beta = await observaPanou(p, ctx.kB, rapid ? 350 : 15_000)
    if (!rapid) {
      for (let i = 0; i < ture; i++) await turaNoua(c3, ctx.captura, ws.id, ctx.A, mesajA(turaExtra++), markers.normal)
      if (opt.tureCatLipseste === 'pagina' && pozitieAncora((await raport(c3, ws.id, ctx.A)).entries) >= 0) {
        throw new Error('Pasajul de plecare a rămas în pagina cea mai recentă după răspunsurile noi')
      }
      const ramas = opt.asteaptaMs - (Date.now() - tBeta); if (ramas > 0) await pause(ramas)
    }
    await opt.inainteDeClic?.()
    if (rapid) await p.evaluate(() => (window as any).__proba.armeaza())
    else await inregistreaza(nume, opt.capat ? null : plecare.topId, durata)
    const tClic = Date.now()
    await randLateral(p, 'Alfa').click()
    const alfa = await observaPanou(p, ctx.kA, opt.manual ? 10_000 : 15_000)
    let manual: any = null
    if (opt.manual) {
      // omul învârte rotița imediat ce vede mesajele lui Alfa
      const inainte = await loc(p); const tOm = Date.now()
      await rotita(p, -120, 3, 30)
      await pause(250); const imediat = await loc(p)
      manual = { tOmMsDeLaClic: tOm - tClic, stInainte: inainte.st, stDupaRotita: imediat.st }
    }
    await capturi.cadru('revenire')
    if (opt.textDupa || opt.manual) { await pause(1200); await turaNoua(c3, ctx.captura, ws.id, ctx.A, mesajA(turaExtra++), markers.normal); await pause(1800) }
    else await pause(5000)
    const final = await stabil(p, 2000)
    const { inreg, capturiSerii: f } = await termina(nume)
    const a = analiza(inreg, ctx.kA, ctx.kB, opt.capat ? null : { topId: plecare.topId, topOff: plecare.topOff }, !!opt.capat)
    let ok = a.ok, motivManual: string | undefined
    if (manual) {
      // după rotița omului: nicio derulare programatică pe scroller și poziția rămâne cea lăsată de om
      const tOmEpoch = inreg.om.find((x: any) => x.fel === 'wheel' && x.e > (inreg.t0 ?? 0))?.e ?? null
      const dupaOm = tOmEpoch === null ? [] : inreg.scrieri.filter((w: any) => w.e > tOmEpoch + 50 && (w.peScroller || w.fel === 'scrollIntoView'))
      manual = { ...manual, stFinal: final.st, derulariProgramaticeDupaOm: dupaOm.length, primele: dupaOm.slice(0, 6).map((w: any) => ({ t: Math.round(w.e - (inreg.t0 ?? 0)), fel: w.fel, v: w.v })) }
      const tinut = Math.abs(final.st - manual.stDupaRotita) <= 2 && manual.stDupaRotita < manual.stInainte - 1
      ok = a.ok && tOmEpoch !== null && inreg.om.some((x: any) => x.e === tOmEpoch && x.dy < 0) && dupaOm.length === 0 && tinut
      motivManual = ok ? undefined : `derularea omului nu a ținut: ${JSON.stringify(manual)}`
    }
    const textNou = opt.textDupa ? { butonSaltLaFinal: final.jump, nouDedesubt: final.nou, aceeasiAncoraSus: final.topId === plecare.topId } : undefined
    if (opt.textDupa && !opt.capat && !final.jump) { ok = false }
    const preconditie = rapid ? { msUltimaRotitaPanaLaClicAlfa: tClic - tRotita, sub800: tClic - tRotita < 800 } : undefined
    if (preconditie && !preconditie.sub800) ok = false
    const motiv = ok ? undefined : preconditie && !preconditie.sub800 ? `PRECONDIȚIE: întoarcerea a venit la ${preconditie.msUltimaRotitaPanaLaClicAlfa} ms după rotiță (nu sub 800 ms)` : motivManual ?? (a.cadreAltaConversatie ? `${a.cadreAltaConversatie} cadre cu altă conversație după primul cadru Alfa` : opt.capat
      ? `nu revine la capăt (primul dfb=${a.primulCadru?.dfb}, ultimul dfb=${a.ultimulCadru?.dfb})`
      : a.cadreDepartePeste1px ? `${plecare.topId} nu stă la ${plecare.topOff}px: ${a.cadreDepartePeste1px}/${a.cadreDupaPrimulAlfa} cadre departe (off ${a.offMin}..${a.offMax}), restore=${a.stariRestaurare.join('>')}, final dfb=${final.dfb}`
      : opt.textDupa && !final.jump ? 'textul nou a sosit, dar butonul „Scroll to latest” nu e oferit' : 'primul cadru Alfa lipsește')
    return { ok, motiv, panouri: [{ cheie: plecare.cheie, mesaje: plecare.n }, beta, alfa], plecare: { topId: plecare.topId, topOff: plecare.topOff, dfb: plecare.dfb, st: plecare.st, n: plecare.n, restore: plecare.restore },
      msRotitaPanaLaClicBeta: tBeta - tRotita, msBetaPanaLaClicAlfa: tClic - tBeta, msRotitaPanaLaClicAlfa: tClic - tRotita, tureCatLipsea: ture, indexAncoraInPagina: indexAncora,
      final: { cheie: final.cheie, topId: final.topId, topOff: final.topOff, dfb: final.dfb, restore: final.restore, jump: final.jump, nou: final.nou }, textNou, manual, preconditie,
      analiza: a, capturi: f.fisiere }
  }

  if (vrea('r1-rapid-sub-800ms')) await pasi.pas('r1-rapid-sub-800ms', ['r-pregatire'], () => varianta('r1-rapid-sub-800ms', { urcare: 2400, asteaptaMs: 0 }))
  if (vrea('r2-peste-1s-text-nou')) await pasi.pas('r2-peste-1s-text-nou', ['r-pregatire'], () => varianta('r2-peste-1s-text-nou', { urcare: 2400, asteaptaMs: 1500, tureCatLipseste: 1, textDupa: true }))
  if (vrea('r3-pagina-mutata')) await pasi.pas('r3-pagina-mutata', ['r-pregatire'], async () => {
    // cititorul urcă în partea cea mai veche a paginii celei mai noi (fără să ceară istoric mai vechi), apoi agentul scrie cât să o mute
    await deschideDinLateral(p, 'Alfa', ctx.kA)
    await stabil(p)
    const l = await loc(p)
    return varianta('r3-pagina-mutata', { urcare: Math.max(1200, l.sh - l.ch - 2200), asteaptaMs: 1200, tureCatLipseste: 'pagina', inainteDeClic: undefined })
  })
  if (vrea('r4-panou-ingust')) await pasi.pas('r4-panou-ingust', ['r-pregatire'], async () => {
    const cdp = await p.context().newCDPSession(p)
    const lat0 = await p.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.min(1000, lat0.w), height: lat0.h, deviceScaleFactor: 0, mobile: false })
    await pause(800)
    const lat = await p.evaluate(sel => ({ w: innerWidth, panou: Math.round(document.querySelector(sel)?.getBoundingClientRect().width ?? 0) }), PANOU)
    try { const r = await varianta('r4-panou-ingust', { urcare: 2400, asteaptaMs: 1500, tureCatLipseste: 1, textDupa: true }); return { ...r, latime: { inainte: lat0, ingust: lat, metoda: 'CDP Emulation.setDeviceMetricsOverride' } } }
    finally { await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined); await cdp.detach().catch(() => undefined); await pause(600) }
  })
  if (vrea('r5-de-la-capat')) await pasi.pas('r5-de-la-capat', ['r-pregatire'], () => varianta('r5-de-la-capat', { capat: true, asteaptaMs: 1500, tureCatLipseste: 1 }))
  if (vrea('r6-derularea-omului-preia')) await pasi.pas('r6-derularea-omului-preia', ['r-pregatire'], () => varianta('r6-derularea-omului-preia', { urcare: 2400, asteaptaMs: 1500, tureCatLipseste: 1, manual: true }))
  if (vrea('r7-dupa-repornire')) await pasi.pas('r7-dupa-repornire', ['r-pregatire'], async () => {
    const plecare = await laMijloc(2400)
    await pause(2000) // locul e scris pe disc (peste întârzierea de 800 ms)
    await c3.restart(); p = c3.page
    await enterGuest(c3 as any)
    const mascota = await mascotaPeEcran(p)
    await openConversation(c3 as any, ws as any)
    await asteapta(async () => (await randLateral(p, 'Alfa').isVisible()), 30_000)
    await pause(1500)
    await instrumenteaza(p)
    await capturi.porneste(p, 'r7-dupa-repornire')
    await p.evaluate(({ a, ms }) => (window as any).__proba.porneste(a, 'r7-dupa-repornire', ms), { a: plecare.topId, ms: 8000 })
    await pause(120)
    await randLateral(p, 'Alfa').click()
    await asteapta(async () => (await cheiePanou(p)) === ctx.kA, 20_000, [20, 50]); await pause(5000)
    const final = await stabil(p, 2000)
    const { inreg, capturiSerii: f } = await termina('r7-dupa-repornire')
    // după repornire panoul de dinainte nu are „Beta” (cheie nulă înainte de clic); regula e aceeași de la primul cadru Alfa
    const a = analiza(inreg, ctx.kA, ctx.kB, { topId: plecare.topId, topOff: plecare.topOff }, false)
    return { ok: a.ok && mascota === 0, motiv: a.ok ? undefined : `după repornire ${plecare.topId} nu stă la ${plecare.topOff}px: ${a.cadreDepartePeste1px}/${a.cadreDupaPrimulAlfa} cadre departe (off ${a.offMin}..${a.offMax}), restore=${a.stariRestaurare.join('>')}`,
      plecare: { topId: plecare.topId, topOff: plecare.topOff, dfb: plecare.dfb }, final: { topId: final.topId, topOff: final.topOff, dfb: final.dfb, restore: final.restore }, mascotaDupaRepornire: mascota,
      analiza: a, capturi: f.fisiere }
  })
}

// ================================================================================================================
// CIORNA · PREGĂTIT pentru a doua corecție (detaliile vin de la coordonator)
// ================================================================================================================
async function scenariuCiorna(pasi: Pasi, capturi: Capturi, umbra: { c3?: Culoar3 }) {
  const m = await porneste(umbra, pasi, draftScenario.workers, draftScenario.rules, draftScenario.code)
  const { c3, ws } = m; const p = c3.page
  const L = (await m.t('Lucru')).conversationId as string, A = (await m.t('Alt')).conversationId as string
  const kL = L, kA = A
  await instrumenteaza(p)
  const panou = p.locator(PANOU)
  const camp = () => panou.getByTestId(ids.composer).locator('textarea').first()
  const bule = (text: string) => p.evaluate(({ sel, text }) => {
    const pn = document.querySelector(sel); if (!pn) return -1
    return Array.from(pn.querySelectorAll('[data-message-id]')).filter(el => !el.parentElement?.closest('[data-message-id]') && (el as HTMLElement).innerText.includes(text)).length
  }, { sel: PANOU, text })
  const stare = async (marcaj: string) => ({ valoareCamp: await camp().inputValue().catch(() => null), bule: await bule(marcaj),
    sendActiv: await panou.getByTestId(ids.send).filter({ visible: true }).isEnabled().catch(() => null),
    avertismente: (await panou.locator('[role="alert"],[role="status"]').allInnerTexts().catch(() => [])).map(x => x.trim()).filter(Boolean).slice(0, 6),
    // semnele cazului „unknown” (reparația 3c3b81d868): rândul „Not confirmed yet.” cu „Send again”; pe 1.1.80 „could not confirm”
    neconfirmat: await panou.getByText('Not confirmed yet.').count().catch(() => -1),
    trimiteDinNou: await panou.getByRole('button', { name: 'Send again' }).count().catch(() => -1),
    cititDeAgent: await panou.getByText('Read by the agent').count().catch(() => -1),
    nuAPututConfirma: await p.getByText(/could not confirm/iu).count().catch(() => -1) })
  const dusIntors = async () => {
    const plecare = await observaPanou(p, kL, 15_000)
    const alt = await deschideDinLateral(p, 'Alt', kA); await pause(1500)
    const lucru = await deschideDinLateral(p, 'Lucru', kL); await pause(3000)
    return [plecare, alt, lucru]
  }
  await deschideDinLateral(p, 'Lucru', kL)
  if (!(await asteapta(async () => (await panou.getByTestId(ids.stop).filter({ visible: true }).count()) === 1, 60_000))) throw new Error('Lucru nu lucrează (Stop lipsă)')
  const journal = () => readMissionJournal(c3, c3.scenariu)
  let activeTurns: {pid:number;turnId:string}[] = []
  const hasTurn = await asteapta(async () => {
    activeTurns = (await journal()).filter(row => row.type === 'turn' && row.mode === 'silent')
    return activeTurns.length === 1
  }, 20_000)
  if (!hasTurn) throw new Error('Agentul Lucru nu are o tură simulată identificabilă unic în jurnal')
  const tura = {pid:activeTurns[0]!.pid,turnId:activeTurns[0]!.turnId}
  const accepts = async () => (await journal()).filter(row => row.type === 'steer' && !row.watchdogNudge && row.pid === tura.pid && row.turnId === tura.turnId)
  const payloads: {messageId:string;runId:string;message:string}[] = []
  p.on('request', request => {
    const match = /\/api\/codevalanche-desktop\/agent\/runs\/([^/]+)\/steer$/u.exec(new URL(request.url()).pathname)
    if (request.method() !== 'POST' || !match) return
    const body = request.postDataJSON()
    if (body?.action !== 'deliver') return
    if (typeof body.message === 'string' && typeof body.messageId === 'string') {
      payloads.push({messageId:body.messageId,runId:decodeURIComponent(match[1]!),message:body.message})
    }
  })
  const delivery = async (after:number, text:string, target:number) => {
    const matchText = (row: typeof payloads[number]) => row.message === text
    await asteapta(async () => (await accepts()).length >= after + target && payloads.filter(matchText).length >= target, 15_000)
    const requests = payloads.filter(matchText)
    const runIds = [...new Set(requests.map(row => row.runId))]
    const contexts = await Promise.all(runIds.map(async id => {
      const summary = await response(c3 as any, '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(id))
      const state = summary.data?.state
      return summary.ok && state?.workspace?.id === ws.id && state.workspace.conversationId === L
    }))
    return {
      tura,
      acceptari:(await accepts()).slice(after).map(row => ({pid:row.pid,turnId:row.turnId,seq:row.seq,atMs:row.atMs})),
      cereri:contexts.every(Boolean) ? requests.map(({messageId,runId}) => ({messageId,runId})) : [],
    }
  }
  await pasi.pas('k1-trimis-schimbat-revenit', [], async () => {
    const M = `CIORNA-K1-${randomUUID().slice(0, 6)} please also check the footer.`
    const start = (await accepts()).length
    await capturi.porneste(p, 'k1')
    await camp().click(); await camp().fill(M); await p.keyboard.press('Enter'); await pause(300)
    const panouri = await dusIntors()
    const st = await stare(M.slice(0, 16)); await capturi.inchide()
    const dovada = await delivery(start,M,1)
    const ok = verificaCiorna({observatie:st,bule:1,ciorna:'',...dovada})
    return { ok, dovada, panouri, motiv: ok ? undefined : `bule=${st.bule} câmp=${JSON.stringify(st.valoareCamp)}`, ...st }
  })
  await pasi.pas('k2-ciorna-noua-inainte-de-confirmare', [], async () => {
    const M = `CIORNA-K2-${randomUUID().slice(0, 6)} rename the second button.`, D = `DRAFT-K2-${randomUUID().slice(0, 6)} not sent yet`
    const start = (await accepts()).length
    await capturi.porneste(p, 'k2')
    const steerRoute = '**/api/codevalanche-desktop/agent/runs/*/steer'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let heldAt: number | null = null
    const delayReceipt = async (route: Route) => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      const body = request.postDataJSON()
      if (body?.action !== 'deliver' || body?.message !== M) return route.continue()
      const upstream = await route.fetch({timeout:15_000})
      if (upstream.ok()) heldAt = Date.now()
      await gate
      await route.fulfill({response:upstream}).catch(() => undefined)
    }
    await p.route(steerRoute,delayReceipt)
    let draftedAt: number | null = null
    let releasedAt: number
    let panouri: Awaited<ReturnType<typeof dusIntors>>
    try {
      await camp().click(); await camp().fill(M); await p.keyboard.press('Enter')
      if (!await asteapta(async () => heldAt !== null, 16_000)) throw new Error('Nu a fost observată confirmarea care trebuia reținută')
      await p.keyboard.type(D, {delay:5})
      if (await camp().inputValue() !== D) throw new Error('Ciorna nu s-a putut introduce cât timp confirmarea era reținută')
      draftedAt = Date.now()
      panouri = await dusIntors()
    } finally {
      releasedAt = Date.now()
      release()
      await p.unroute(steerRoute,delayReceipt)
    }
    const st = await stare(M.slice(0, 16)); await capturi.inchide()
    const dovada = await delivery(start,M,1)
    const confirmareRetinuta = heldAt !== null && draftedAt !== null && heldAt <= draftedAt && draftedAt <= releasedAt
    const ok = verificaCiorna({observatie:st,bule:1,ciorna:D,intarziereCeruta:true,confirmareRetinuta,...dovada})
    return { ok, dovada, panouri, confirmareRetinuta, heldAt, draftedAt, releasedAt, motiv: ok ? undefined : `bule=${st.bule} câmp=${JSON.stringify(st.valoareCamp)} (aștept ciorna intactă)`, ...st }
  })
  await pasi.pas('k3-acelasi-text-de-doua-ori', [], async () => {
    await camp().fill('')
    const M = `CIORNA-K3-${randomUUID().slice(0, 6)} same words twice on purpose.`
    const start = (await accepts()).length
    await capturi.porneste(p, 'k3')
    await camp().click(); await camp().fill(M); await p.keyboard.press('Enter')
    await asteapta(async () => (await bule(M.slice(0, 16))) === 1, 15_000)
    await camp().click(); await camp().fill(M); await p.keyboard.press('Enter')
    await asteapta(async () => (await bule(M.slice(0, 16))) === 2, 15_000)
    const panouri = await dusIntors()
    const st = await stare(M.slice(0, 16)); await capturi.inchide()
    const dovada = await delivery(start,M,2)
    const ok = verificaCiorna({observatie:st,bule:2,ciorna:'',...dovada})
    return { ok, dovada, panouri, motiv: ok ? undefined : `bule=${st.bule} (aștept 2) câmp=${JSON.stringify(st.valoareCamp)}`, ...st }
  })
  // k4 (încercare, NU obligatoriu): ipoteza coordonatorului pentru „unknown” — în composerul panoului se alege alt model
  // (alt harness) decât al agentului pornit de Coordonator, apoi se trimite cât lucrează. Se consemnează ce oferă selectorul.
  await pasi.pas('k4-harness-diferit-incercare', [], async () => {
    const trig = panou.getByTestId(ids.modelTrigger).first()
    if (!(await trig.isVisible().catch(() => false))) return { ok: true, limita: 'selectorul de model nu e vizibil în panoul agentului' }
    const modelInainte = (await trig.innerText().catch(() => '')).trim()
    await trig.click(); await pause(800)
    const optiuni = await p.locator('[data-testid^="playlist-model-"]').evaluateAll(els => els.filter(e => (e as HTMLElement).offsetParent !== null).map(e => ({ id: e.getAttribute('data-testid'), text: (e as HTMLElement).innerText.trim().slice(0, 60), dezactivat: e.getAttribute('aria-disabled') ?? (e as HTMLButtonElement).disabled ?? null })))
    const alta = optiuni.find(o => o.id && !o.id.startsWith('playlist-model-picker') && !/^playlist-model-codex--/u.test(o.id) && o.dezactivat !== 'true' && o.dezactivat !== true)
    if (!alta) { await p.keyboard.press('Escape'); return { ok: true, limita: 'niciun model de alt harness oferit în modul de test (agenți simulați); ipoteza nu se poate încerca aici', modelInainte, optiuni } }
    await p.getByTestId(alta.id!).first().click().catch(() => undefined); await pause(800)
    const modelDupa = (await trig.innerText().catch(() => '')).trim()
    const M = `CIORNA-K4-${randomUUID().slice(0, 6)} other harness chosen.`
    await capturi.porneste(p, 'k4')
    await camp().click(); await camp().fill(M); await p.keyboard.press('Enter'); await pause(300)
    await dusIntors()
    const st = await stare(M.slice(0, 16)); await capturi.inchide()
    return { ok: true, informativ: true, modelInainte, modelAles: alta, modelDupa, optiuni, ...st }
  })
}

// ================================================================================================================
// C0 · acțiunea principală a composerului (scenariul d), pe panoul principal și pe panoul agentului
// ================================================================================================================
type Zona = 'principal' | 'panou'
/** Câmpul composerului din zonă: în panoul agentului, sau primul vizibil care NU e în panoul agentului. */
async function campDin(page: Page, zona: Zona): Promise<Locator> {
  if (zona === 'panou') return page.locator(PANOU).getByTestId(ids.composer).filter({ visible: true }).locator('textarea').first()
  const toate = page.getByTestId(ids.composer).filter({ visible: true }).locator('textarea')
  for (let i = 0; i < await toate.count(); i++) { const x = toate.nth(i); if (!(await x.evaluate((e, sel) => !!e.closest(sel), PANOU))) return x }
  throw new Error('composerul panoului principal lipsește')
}
async function c0Masura(page: Page, zona: Zona, suprafata: string, stare: string) {
  const date = await page.evaluate(({ composer, sendId, stopId, perm, zona, PANOU }) => {
    const inZona = (el: Element) => zona === 'panou' ? !!el.closest(PANOU) : !el.closest(PANOU)
    const vis = (el: Element) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05 }
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }
    const nume = (el: Element) => (el.getAttribute('aria-label') || el.getAttribute('title') || (el as HTMLElement).innerText || '').trim().slice(0, 60)
    const fel = (id: string) => [...document.querySelectorAll(`[data-testid="${id}"]`)].filter(e => vis(e) && inZona(e)).map(b => ({ nume: nume(b), dezactivat: (b as HTMLButtonElement).disabled, ...box(b) }))
    const ta = [...document.querySelectorAll(`[data-testid="${composer}"] textarea`)].find(e => inZona(e) && vis(e)) as HTMLTextAreaElement | undefined
    const permisiuni = [...document.querySelectorAll(`[data-testid="${perm}"]`)].filter(e => inZona(e)).map(e => ({ vizibil: vis(e), text: (e as HTMLElement).innerText.trim().slice(0, 50), mod: e.getAttribute('data-permission-mode'), ...box(e) }))
    return { send: fel(sendId), stop: fel(stopId), focusInComposer: !!ta && document.activeElement === ta, valoare: ta?.value ?? null, permisiuni, latimeFereastra: innerWidth }
  }, { composer: ids.composer, sendId: ids.send, stopId: ids.stop, perm: ids.permissionTrigger, zona, PANOU })
  const cap = path.join(out, `c0-${suprafata}-${stare}.png`)
  await page.screenshot({ path: cap })
  const r = { suprafata, stare, zona, ...date, captura: cap }
  appendFileSync(path.join(out, 'c0.jsonl'), JSON.stringify(r) + '\n')
  return r
}
async function c0Secventa(page: Page, zona: Zona, suprafata: string, lucru: boolean) {
  const tinta = await campDin(page, zona)
  await tinta.click(); await tinta.fill('')
  const gol = await c0Masura(page, zona, suprafata, `${lucru ? 'lucru' : 'repaus'}-1-gol`)
  await page.keyboard.type('Text de proba C0', { delay: 25 }); await pause(400)
  const text = await c0Masura(page, zona, suprafata, `${lucru ? 'lucru' : 'repaus'}-2-text`)
  await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace'); await pause(400)
  const golit = await c0Masura(page, zona, suprafata, `${lucru ? 'lucru' : 'repaus'}-3-golit`)
  const loc = (x?: { x: number; y: number; w: number; h: number }) => x ? `${x.x},${x.y},${x.w}x${x.h}` : '-'
  const reguli = lucru ? {
    golUnStop: gol.stop.length === 1 && gol.send.length === 0,
    textUnSend: text.send.length === 1 && text.stop.length === 0,
    acelasiLoc: loc(gol.stop[0]) === loc(text.send[0]),
    golitStopInapoi: golit.stop.length === 1 && golit.send.length === 0 && loc(golit.stop[0]) === loc(gol.stop[0]),
  } : {
    faraStop: gol.stop.length === 0 && text.stop.length === 0 && golit.stop.length === 0,
    textUnSend: text.send.length === 1,
    golEgalGolit: JSON.stringify(gol.send) === JSON.stringify(golit.send),
  }
  const ok = Object.values(reguli).every(Boolean) && gol.focusInComposer && golit.focusInComposer
  return { ok, motiv: ok ? undefined : `C0 ${suprafata} ${lucru ? 'lucru' : 'repaus'}: ${JSON.stringify(reguli)} focus=${gol.focusInComposer}/${golit.focusInComposer}`, reguli,
    permisiuni: gol.permisiuni, latimeFereastra: gol.latimeFereastra,
    gol: { send: gol.send, stop: gol.stop }, text: { send: text.send, stop: text.stop }, golit: { send: golit.send, stop: golit.stop } }
}

async function scenariuC0(pasi: Pasi, capturi: Capturi, umbra: { c3?: Culoar3 }) {
  const m = await porneste(umbra, pasi, composerScenario.workers, composerScenario.rules, composerScenario.code)
  const { c3, ws } = m; const p = c3.page
  await capturi.porneste(p, 'c0')
  const chat = { ...ws, conversationId: (await api(c3 as any, `/api/codevalanche/workspaces/${encodeURIComponent(ws.id)}/conversations`, 'POST', { modelId: 'codex:playlist-missions' })).conversation.id }
  await pasi.pas('d-chat-repaus', [], async () => { await openConversation(c3 as any, chat as any); return c0Secventa(p, 'principal', 'chat', false) })
  await pasi.pas('d-chat-lucru', [], async () => {
    const inp = composerInput(c3 as any).first(); await inp.click(); await inp.fill('QA_COR_C0_HOLD keep working.'); await p.keyboard.press('Enter')
    await expect(p.getByTestId(ids.stop).filter({ visible: true })).toHaveCount(1, { timeout: 30_000 })
    return c0Secventa(p, 'principal', 'chat', true)
  })
  const E = (await m.t('Export')).conversationId as string, R = (await m.t('Raport PDF')).conversationId as string
  await asteapta(async () => ['done', 'done_not_verified', 'verified'].includes((await m.t('Raport PDF'))?.state), 60_000, [500, 1000])
  const permisiuni: Record<string, unknown>[] = []
  await pasi.pas('c0-latimi', [], async () => {
    const rez: Record<string, any> = {}
    const cdp = await p.context().newCDPSession(p)
    const lat0 = await p.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    for (const latime of ['normal', 'ingust', 'maximizat'] as const) {
      let metoda = 'neschimbat'
      if (latime === 'ingust') { await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.min(1000, lat0.w - 200), height: lat0.h, deviceScaleFactor: 0, mobile: false }); metoda = 'CDP Emulation.setDeviceMetricsOverride' }
      if (latime === 'maximizat') {
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        const r = await p.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke('window_toggle_maximize'))
        if (r?.ok !== true || r.maximized !== true) throw new Error('Maximizarea ferestrei nu a fost confirmată: ' + JSON.stringify(r))
        metoda = 'Tauri window_toggle_maximize ' + JSON.stringify(r)
      }
      await pause(1200)
      await openConversation(c3 as any, ws as any)
      const w = await p.evaluate(() => innerWidth)
      if (latime === 'ingust' && !(w < lat0.w)) throw new Error(`Lățimea nu s-a redus: ${lat0.w} → ${w}`)
      const coord = await c0Secventa(p, 'principal', `coordonator-${latime}`, false)
      await deschideDinLateral(p, 'Export', E)
      await expect(p.locator(PANOU).getByTestId(ids.stop).filter({ visible: true })).toHaveCount(1, { timeout: 30_000 })
      const pl = await c0Secventa(p, 'panou', `worker-${latime}`, true)
      const princDupa = await c0Masura(p, 'principal', `coordonator-langa-panou-${latime}`, 'repaus-0')
      await deschideDinLateral(p, 'Raport PDF', R)
      const pr = await c0Secventa(p, 'panou', `worker-${latime}`, false)
      permisiuni.push({ latime, principal: princDupa.permisiuni, panouLucru: pl.permisiuni, panouRepaus: pr.permisiuni, coordonatorSingur: coord.permisiuni })
      rez[latime] = { metoda, latimeFereastra: w, coordonatorRepaus: coord, workerLucruPanou: pl, workerRepausPanou: pr }
      if (latime === 'maximizat') await p.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke('window_toggle_maximize')).catch(() => undefined)
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined); await cdp.detach().catch(() => undefined)
    const toate = Object.values(rez).flatMap((x: any) => [x.coordonatorRepaus, x.workerLucruPanou, x.workerRepausPanou])
    const ok = toate.every(x => x.ok)
    const lat = Object.fromEntries(Object.entries(rez).map(([k, v]: any) => [k, { metoda: v.metoda, latimeFereastra: v.latimeFereastra, coordonatorRepaus: v.coordonatorRepaus.ok, workerLucruPanou: v.workerLucruPanou.ok, workerRepausPanou: v.workerRepausPanou.ok }]))
    return { ok, motiv: ok ? undefined : toate.filter(x => !x.ok).map(x => x.motiv).join(' | '), latimi: lat, detalii: rez }
  }, 10 * 60_000)
  await pasi.pas('c0-permisiuni', [], async () => {
    // pe rc1 selectorii de permisiuni sunt încă așteptați prezenți, neschimbați față de 1.1.80: aici doar se numără și se consemnează
    const rez = permisiuni.map((x: any) => ({ latime: x.latime, principal: x.principal.length, panouLucru: x.panouLucru.length, panouRepaus: x.panouRepaus.length,
      texte: [...new Set([...x.principal, ...x.panouLucru, ...x.panouRepaus].map((y: any) => `${y.text}|${y.mod}|vizibil=${y.vizibil}`))] }))
    writeFileSync(path.join(out, 'c0-permisiuni.json'), JSON.stringify(permisiuni, null, 1))
    return { ok: permisiuni.length === 3, numarate: rez }
  })
  await pasi.pas('c0-coordonator-lucru', [], async () => {
    await openConversation(c3 as any, ws as any)
    const inp = composerInput(c3 as any).first(); await inp.click(); await inp.fill('QA_COR_C0_HOLD keep working, coordinator.'); await p.keyboard.press('Enter')
    await expect(p.getByTestId(ids.stop).filter({ visible: true })).toHaveCount(1, { timeout: 30_000 })
    return c0Secventa(p, 'principal', 'coordonator-normal', true)
  })
  await pasi.pas('d-tastatura-focus', ['d-chat-lucru'], async () => {
    await openConversation(c3 as any, chat as any)
    const input = composerInput(c3 as any).first()
    await input.click(); await input.fill('')
    const bule = await p.getByTestId(ids.userMessage).count()
    await p.keyboard.press('Enter'); await pause(1000)
    const enterGol = (await p.getByTestId(ids.userMessage).count()) === bule && (await p.getByTestId(ids.stop).filter({ visible: true }).count()) === 1
    await input.focus(); await p.keyboard.press('Escape')
    const escCaBaza = await asteapta(async () => (await p.getByTestId(ids.stop).filter({ visible: true }).count()) === 0, 15_000, [300, 600])
    await input.focus()
    let tabLaActiune = false
    for (let i = 0; i < 10 && !tabLaActiune; i++) { await p.keyboard.press('Tab'); tabLaActiune = await p.evaluate(([a, b, c]) => ([a, b, c] as string[]).includes(document.activeElement?.getAttribute('data-testid') ?? ''), [ids.stop as string, ids.send as string, 'composer-voice-mode-start']) }
    const ok = enterGol && escCaBaza && tabLaActiune
    return { ok, motiv: ok ? undefined : `enterGol=${enterGol} escCaBaza=${escCaBaza} tabLaActiune=${tabLaActiune}`, enterGol, escCaBaza, tabLaActiune }
  })
  await capturi.inchide()
}

test(`Proba chat-rc (${SCENARIU})`, async () => {
  test.setTimeout(80 * 60_000)
  const umbra: { c3?: Culoar3 } = {}
  const pasi = new Pasi(n => umbra.c3?.page?.screenshot({ path: path.join(out, n + '.png') }).catch(() => undefined) ?? Promise.resolve())
  const capturi = new Capturi()
  rec('rulare', { ok: true, obligatorii: OBLIGATORII[SCENARIU], variante: VARIANTE.length ? VARIANTE : 'toate', agent: 'simulat (CLI-ul de misiuni al aplicatiei) — dovadă sintetică' })
  try {
    await pasi.pregatire('pornire', async () => {
      if (SCENARIU === 'revenire') await scenariuRevenire(pasi, capturi, umbra)
      else if (SCENARIU === 'ciorna') await scenariuCiorna(pasi, capturi, umbra)
      else await scenariuC0(pasi, capturi, umbra)
      return { pulse: await umbra.c3?.pulse().catch(() => null), pidsPornite: umbra.c3?.pids }
    })
  } finally {
    try { pasi.inchide() } catch { /* */ }
    await capturi.opreste()
    rec('pids', { ok: true, pidsPornite: umbra.c3?.pids ?? [] })
    await umbra.c3?.stop().catch(() => undefined)
    const serii = capturi.serii
    rec('capturi', { ok: serii.length > 0 && serii.every(f => f.ok === true), serii })
  }
  const { verdictPasi } = await import(pathToFileURL(path.join(PROBA_DIR, 'verifica-pasi.mjs')).href)
  const v = verdictPasi(readFileSync(PASI_JSONL, 'utf8'), OBLIGATORII[SCENARIU], out)
  writeFileSync(path.join(out, 'verdict-spec.json'), JSON.stringify(v, null, 1))
  if (!v.ok) throw new Error(`Scenariul ${SCENARIU} ROȘU: ${v.obligatoriiVerzi}/${v.obligatoriiTotal}. ${v.motive.slice(0, 4).join(' | ')}`)
})
