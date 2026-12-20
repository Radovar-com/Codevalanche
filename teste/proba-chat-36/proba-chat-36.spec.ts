// COR-P (execuția 36, 5 dec 2026) · PROBELE CHAT pe Windows pentru recepția 1.1.78.6 (martor: 1.1.78.5).
// Lista de lucru: AUDIT-INTEGRAL-CHAT-COORDONATOR-5D.md (tabelul probelor, §5/§5b, cele 15 forme, filmele 1–2).
// Rulată DOAR de Proba-Chat.ps1, care copiază spec-ul în <checkout>/teste/proba-chat-36/ cât rulează.
//
// Disciplina (aceeași ca proba Coordonator a lui COR-T): fiecare grup are lista lui de pași OBLIGATORII; fiecare pas
// scrie o linie în pasi.jsonl (cu `rulare`); la final verdictul se calculează din fișier cu verifica-pasi.mjs și testul
// PICĂ dacă un pas e fals, aruncă, expiră, lipsește sau e neexecutat. Filmarea și jurnalele se scriu în `finally`.
// Pașii „informativ” (ex. adaptoare fără cont în profilul de probă, Narrator cu ascultător) se înscriu cu
// `stare:"deschis: …"` și NU sunt obligatorii: apar în VERDICT ca deschiși, nu pot face rularea verde sau roșie.
//
//   PROBA_GRUP=chat      C0 Chat (repaus + activ, clic + tastatură), T01 (+ segmentele deschise separat), T02, T04 Claude,
//                        T05 ×3 cu mesaj efectiv în coadă, T03 (înainte/după confirmare + redeschiderea istoricului) -> FILMUL 1
//   PROBA_GRUP=erori     T06: port liber, port ocupat, acces refuzat, neconcludent, eșec care blochează; + după redeschidere
//   PROBA_GRUP=continut  T07, T08 (cele 15 forme + rezultat fără text), selecția în flux, §5.1 video pauză/redare + între agenți,
//                        T13 Ctrl+F în ieșirea pliată + ieșire/restaurare, T14 notificări                       -> FILMUL 2
//   PROBA_GRUP=istoric   T15: 5.000 de mesaje (registru în formatul vechi, generat în profilul de probă), 30 de deschideri,
//                        p95 față de 100 ms, ancora în paragraf, tastatură, arbore de accesibilitate, contrast ridicat, zoom 200%
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, modelsInventory, openConversation, response } from '../lib/user-journeys.ts'
import { Atelier } from '../examen/atelier.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids'

type Grup = 'chat' | 'erori' | 'continut' | 'istoric'
const GRUP = (getEnvironment().PROBA_GRUP ?? '').trim() as Grup
const out = getEnvironment().STACHETA_REZULTATE!
const VIDEO_DIR = getEnvironment().PROBA_VIDEO_DIR!
const ETICHETA = getEnvironment().PROBA_ETICHETA ?? `chat-${GRUP}`
const FFMPEG = getEnvironment().PROBA_FFMPEG ?? ''
const PROBA_DIR = getEnvironment().PROBA_DIR ?? 'E:/work/fixtures/mesaje/proba'
const RULARE = getEnvironment().PROBA_RULARE || ETICHETA + '-' + randomUUID().slice(0, 8)
const INJECTIE = getEnvironment().PROBA_INJECTEAZA ?? ''
const FILM_SURSA = getEnvironment().PROBA_FILM_SURSA ?? ''
const BAZA_T15 = getEnvironment().PROBA_BAZA_T15 ?? ''
// 11 dec 2026: doar redeschiderea pasului t01-segmente-redeschis pe un profil vechi (copie), fără Claude: PROBA_REDESCHIS_DOAR=1, PROBA_ID_PAS=<data-step-id>.
const REDESCHIS_DOAR = (getEnvironment().PROBA_REDESCHIS_DOAR ?? '') === '1'
if (!['chat', 'erori', 'continut', 'istoric'].includes(GRUP)) throw new Error('PROBA_GRUP trebuie să fie chat, erori, continut sau istoric')
if (!out || !VIDEO_DIR) throw new Error('Lipsesc STACHETA_REZULTATE / PROBA_VIDEO_DIR')
mkdirSync(out, { recursive: true }); mkdirSync(VIDEO_DIR, { recursive: true })
const PASI_JSONL = path.join(out, 'pasi.jsonl')
const T0 = Date.now()
const s = (ms: number) => Math.round(ms / 100) / 10
const err = (c: unknown) => String(c instanceof Error ? c.message : c).replace(/\u001b\[[0-9;]*m/gu, '').split('\n')[0]!.slice(0, 300)
const rec = (pas: string, r: Record<string, unknown>) => appendFileSync(PASI_JSONL, JSON.stringify({ rulare: RULARE, grup: GRUP, pas, t: s(Date.now() - T0), ...(INJECTIE ? { injectie: INJECTIE } : {}), ...r }) + '\n')
const recRand = (moment: string, r: unknown) => appendFileSync(path.join(out, 'randuri.jsonl'), JSON.stringify({ moment, t: s(Date.now() - T0), ...(r as object) }) + '\n')
// Lansatoarele copiază doar spec-ul în checkout-ul de probă.
function raportInstalare(inst: { status: number; ok: unknown; error: unknown; message: string | null }, sec: number) {
  return { ...inst, informativ: true, sec }
}

type JEv = { runId: string; seq: number; ts: string; kind: string; conv: string | null; reason: string | null; cod: string | null }

function evenimenteMotor(text: string): JEv[] {
  const rez: JEv[] = []
  const linii = text.split('\n')
  for (const [i, l] of linii.entries()) {
    if (!l.trim()) continue
    let e
    try {
      e = JSON.parse(l)
    } catch (c) {
      // La următoarea citire reîncercăm ultima linie încă nesigilată de scriitor.
      if (i === linii.length - 1 && c instanceof SyntaxError && l.trimStart().startsWith('{')) break
      throw new Error(`JSON invalid în jurnalul motorului la linia ${i + 1}`)
    }
    if (!e || typeof e.runId !== 'string' || !e.runId || !Number.isSafeInteger(e.seq) || e.seq < 0
      || typeof e.ts !== 'string' || !e.ts || typeof e.kind !== 'string' || !e.kind) {
      throw new Error(`Eveniment invalid la linia ${i + 1}`)
    }
    rez.push({ runId: e.runId, seq: e.seq, ts: e.ts, kind: e.kind, reason: e.payload?.reason ?? null,
      conv: e.payload?.workspace?.conversationId ?? e.payload?.nativeRunBinding?.conversationId ?? null, cod: e.payload?.error?.code ?? null })
  }
  return rez
}

type Cerere = { url(): string }
type Urma = { t: number; ev: string; cale: string; runId: string | null; status?: number | null }

function urmarireStop(st: number) {
  const urmeCerere: Urma[] = []
  const onReq = (q: Cerere) => {
    try {
      const cale = new URL(q.url()).pathname
      if (cale.endsWith('/cancel')) urmeCerere.push({ t: Date.now() - st, ev: 'cerere', cale, runId: cale.match(/(run_[0-9a-z_]+)/u)?.[1] ?? null })
    } catch {
      urmeCerere.push({ t: Date.now() - st, ev: 'eroare-cerere', cale: '', runId: null })
    }
  }
  const onFin = async (q: Cerere & { response(): Promise<{ status(): number } | null> }) => {
    try {
      const cale = new URL(q.url()).pathname
      if (!cale.endsWith('/cancel')) return
      const r = await q.response()
      urmeCerere.push({ t: Date.now() - st, ev: 'raspuns', cale, runId: null, status: r?.status() ?? null })
    } catch {
      urmeCerere.push({ t: Date.now() - st, ev: 'eroare-raspuns', cale: '', runId: null })
    }
  }
  return { urmeCerere, onReq, onFin }
}

// Numai probe cu o fereastră fizică impusă. Păstrăm și abaterile dintre capete.
async function masoaraInterval<T>(durata: number, pas: number, citeste: () => Promise<T>) {
  const inceput = performance.now()
  const mostre: { inceputMs: number; ms: number; valoare: T }[] = []
  await expect.poll(async () => {
    const inceputMs = performance.now() - inceput
    const valoare = await citeste()
    mostre.push({ inceputMs, ms: performance.now() - inceput, valoare })
    return inceputMs
  }, { intervals: [pas], timeout: durata + 5000 }).toBeGreaterThanOrEqual(durata)
  return mostre
}

// Citirea de după limită confirmă că Stop nu a revenit. Singură nu dovedește dispariția la timp.
function repausLaTermen(mostre: { ms: number; valoare: boolean }[], termen: number) {
  return mostre.findLast(x => x.ms <= termen)?.valoare === false && mostre.at(-1)?.valoare === false
}

async function conversatieActiva(page: Page, id: string, timeout: number) {
  await page.waitForFunction(id => {
    const rand = document.querySelector(`[data-codevalanche-sidebar-row="${CSS.escape(id)}"]`)
    return rand ? rand.getAttribute('aria-current') === 'page' && rand.getAttribute('aria-busy') !== 'true'
      : new URL(location.href).searchParams.get('conversationId') === id
  }, id, { timeout })
}

async function scrieCiorna(input: Locator, text: string, workspaceId: string, conversationId: string, timeout: number) {
  // Înregistrăm ascultătorul înainte de fill, inclusiv pentru salvarea sincronă.
  const martor = await input.evaluateHandle((el, date) => {
    const control = new AbortController()
    const { signal } = control
    let editat = false
    el.addEventListener('input', () => { editat = (el as HTMLTextAreaElement).value === date.text }, { signal, capture: true })
    const rezultat = new Promise<boolean>(resolve => {
      window.addEventListener('codevalanche-studio-composer-draft-persisted', e => {
        const d = (e as CustomEvent).detail
        if (editat && d?.workspaceId === date.workspaceId && d.conversationId === date.conversationId) resolve(true)
      }, { signal })
      AbortSignal.timeout(date.timeout).addEventListener('abort', () => resolve(false), { signal })
    })
    return { rezultat, control }
  }, { text, workspaceId, conversationId, timeout })
  try {
    await input.fill(text)
    if (!await martor.evaluate(m => m.rezultat)) throw new Error('Lipsește confirmarea de salvare pentru ciornă')
  } finally {
    await martor.evaluate(m => m.control.abort())
    await martor.dispose()
  }
}

async function deruleaza(page: Page, delta: number, timeout: number) {
  // wheel nu așteaptă sfârșitul derulării. La capătul listei nu se emite scrollend.
  const martor = await page.evaluateHandle(ms => {
    const control = new AbortController()
    const { signal } = control
    const rezultat = new Promise<boolean>(resolve => {
      let miscare = false
      document.addEventListener('scroll', () => { miscare = true }, { capture: true, signal })
      document.addEventListener('scrollend', () => { if (miscare) resolve(true) }, { capture: true, signal })
      AbortSignal.timeout(ms).addEventListener('abort', () => resolve(false), { signal })
    })
    return { control, rezultat }
  }, timeout)
  try {
    await page.mouse.wheel(0, delta)
    return await martor.evaluate(m => m.rezultat)
  } finally {
    await martor.evaluate(m => m.control.abort())
    await martor.dispose()
  }
}

async function redaVideo(player: Locator, secunde: number, pauza: boolean, timeout = 15_000) {
  await player.evaluate((el, opt) => {
    const v = el as HTMLVideoElement
    const start = v.currentTime
    const sursa = v.currentSrc || v.src
    const flux = v.srcObject
    v.muted = true
    const control = new AbortController()
    const { signal } = control
    return new Promise<void>((resolve, reject) => {
      const esec = (motiv: string) => {
        if (signal.aborted) return
        control.abort()
        v.pause()
        reject(new Error(motiv))
      }
      const progres = () => {
        if (!v.isConnected) return esec('player detașat în timpul redării')
        if (v.srcObject !== flux || (sursa && (v.currentSrc || v.src) !== sursa)) return esec('altă sursă video în timpul redării')
        if (!Number.isFinite(v.currentTime - start) || v.paused || v.seeking || v.currentTime - start < opt.secunde) return
        control.abort()
        if (opt.pauza) {
          v.pause()
          if (!v.paused) return reject(new Error('playerul nu a intrat în pauză'))
        }
        resolve()
      }

      v.addEventListener('seeking', () => esec('salt în timpul redării'), { signal })
      v.addEventListener('ended', () => esec('film încheiat înainte de măsurare'), { signal })
      v.addEventListener('error', () => esec('eroare de redare video'), { signal })
      AbortSignal.timeout(opt.timeout).addEventListener('abort', () => esec('timp expirat la redare'), { signal })
      v.play().then(() => {
        if (signal.aborted) return
        v.addEventListener('timeupdate', progres, { signal })
        progres()
      }, e => esec(String(e)))
    })
  }, { secunde, pauza, timeout }, { timeout })
}

class CarligLipsa extends Error { constructor(ce: string) { super('cârlig lipsă: ' + ce) } }

// ---- T05 întărit (6 dec 2026): jurnalul motorului, coada pe pauză, verdictul din t05-verdict.mjs ----------------------
// ---- Adaptoare non-Claude (6 dec 2026): PROBA_ADAPTOR = codex | gemini | local rulează DOAR grupul T05 (fără C0/T01/T02/T03/T04) ----
const ADAPTOR = (getEnvironment().PROBA_ADAPTOR ?? '').trim() as '' | 'codex' | 'gemini' | 'local'
if (!['', 'codex', 'gemini', 'local'].includes(ADAPTOR)) throw new Error('PROBA_ADAPTOR trebuie să fie codex, gemini sau local')
if (ADAPTOR && GRUP !== 'chat') throw new Error('PROBA_ADAPTOR merge doar cu grupul chat')
class Neprobat extends Error { constructor(readonly motiv: string, readonly detalii: Record<string, unknown> = {}) { super('NEPROBAT: ' + motiv) } }
// Cu adaptor, 0 stopuri e voie (doar răspunsul: proba „local-raspuns”); fără adaptor, minim 1.
const T05_N = Math.trunc(Number(getEnvironment().PROBA_T05_STOPURI ?? '3'))
const T05_STOPURI = Math.max(ADAPTOR ? 0 : 1, Math.min(30, Number.isFinite(T05_N) ? T05_N : 3))
// PROBA_T05_DOAR=1: cu Claude, rulează doar seria T05 (regula lui Maintainer, 6 dec: după o reparație se reprobează doar ce era roșu).
const T05_DOAR = (getEnvironment().PROBA_T05_DOAR ?? '') === '1'
const RETARDE = (getEnvironment().PROBA_T05_RETARDE ?? '100,300,1000,150,400,1000,250,700,120,1000').split(',').map(x => Number(x.trim())).filter(x => Number.isFinite(x) && x >= 0)
const T05_PASI = Array.from({ length: T05_STOPURI }, (_, k) => `t05-stop-${k + 1}`)
const T05_APASARI = path.join(out, 't05-apasari.jsonl')
const TERMINAL_RE = /^run\.(finished|cancelled|failed|errored|aborted|completed)$/u

export const OBLIGATORII: Record<Grup, string[]> = {
  chat: REDESCHIS_DOAR ? ['t01-segmente-redeschis'] : ADAPTOR || T05_DOAR ? [...(ADAPTOR === 'local' ? ['local-raspuns', ...(getEnvironment().PROBA_LOCAL_DIN_MERS === '1' ? ['local-din-mers'] : []), ...(getEnvironment().PROBA_LOCAL_LUNG === '1' ? ['local-lung', ...(getEnvironment().PROBA_LOCAL_64K === '1' ? ['local-peste-64k'] : [])] : [])] : []), ...T05_PASI] : ['c0-chat-repaus', 't02-inainte-primul-caracter', 't01-ordine', 't01-segmente', 't02-doua-consecutive', 't02-text-identic',
    'c0-chat-activ', 't04-claude-coada', ...T05_PASI, 't03-inainte-confirmare', 't03-dupa-confirmare',
    't01-redeschis', 't01-segmente-redeschis', 't03-istoric-redeschis'],
  erori: ['t06-pasi', 't06-port-liber', 't06-port-ocupat', 't06-acces-refuzat', 't06-esec-blocant', 't06-contor-grup', 't06-redeschis'],
  continut: ['t08-pregatire', 't08-forme-15', 't08-fara-text', 't07-actiuni-unice', 't07-raspuns-lung', 't07-tastatura', 't08-selectie-in-flux',
    's51-video-pauza', 's51-video-redare', 't08-video-intre-agenti', 't13-ctrlf-pliat', 't13-iesire-restaurare', 't13-ctrlf-dupa-repornire', 't14-o-notificare-fundal'],
  istoric: ['t15-istoric-5000', 't03-istoric-format-vechi', 't15-30-deschideri', 't15-30-pliuri', 't15-ancora-paragraf', 't15-tastatura',
    't15-arbore-accesibilitate', 't15-contrast-ridicat', 't15-zoom-200'],
}

// ---- registrul strict ---------------------------------------------------------------------------------------------
class Pasi {
  readonly ok = new Map<string, boolean>(); primaCauza: string | null = null
  constructor(private readonly shot: (n: string) => Promise<unknown>) {}
  async pas(pas: string, depinde: string[], fn: () => Promise<Record<string, unknown> & { ok: boolean }>, bugetMs = 6 * 60_000) {
    const lipsa = depinde.filter(d => this.ok.get(d) !== true)
    if (lipsa.length) { rec(pas, { ok: false, stare: 'neexecutat', depinde: lipsa, cauza: this.primaCauza }); this.ok.set(pas, false); return null }
    if (INJECTIE === `omite:${pas}`) { this.ok.set(pas, false); return null }
    let timer: NodeJS.Timeout | undefined
    const corp = (async () => {
      if (INJECTIE === `esec:${pas}`) return { ok: false, motiv: `EȘEC INJECTAT CONTROLAT la pasul „${pas}”` }
      return fn()
    })(); corp.catch(() => undefined)
    try {
      const r = await Promise.race([corp, new Promise<never>((_, nu) => { timer = setTimeout(() => nu(new Error(`timp expirat (${bugetMs / 1000} s)`)), bugetMs) })])
      const ok = r.ok === true; rec(pas, { ...r, ok }); this.ok.set(pas, ok)
      if (!ok) { this.primaCauza ??= `${pas}: ${String(r.motiv ?? 'verificare falsă')}`; await this.shot('rosu-' + pas) }
      return ok ? r : null
    } catch (c) { rec(pas, { ok: false, eroare: err(c) }); this.ok.set(pas, false); this.primaCauza ??= `${pas}: ${err(c)}`; await this.shot('eroare-' + pas); return null }
    finally { clearTimeout(timer) }
  }
  /** Rând informativ, NU obligatoriu: ce rămâne deschis cu motivul exact. */
  deschis(pas: string, motiv: string, r: Record<string, unknown> = {}) { rec(pas, { ok: false, stare: 'deschis: ' + motiv, informativ: true, ...r }) }
  informativ(pas: string, r: Record<string, unknown>) { rec(pas, { ...r, informativ: true }) }
  inchide() {
    const scrise = new Set(existsSync(PASI_JSONL) ? readFileSync(PASI_JSONL, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).pas) : [])
    for (const p of OBLIGATORII[GRUP]) if (!scrise.has(p) && INJECTIE !== `omite:${p}`) rec(p, { ok: false, stare: 'neexecutat', cauza: this.primaCauza ?? 'testul s-a oprit înainte' })
  }
}

// ---- filmarea: cadre CDP cu marca lor de timp -> ffmpeg la 10 cadre/s, timp real (fără tăieturi) -----------------
class Filmare {
  readonly dir: string; private cdp: CDPSession | null = null; private n = 0
  private eroareCadru: string | null = null
  readonly cadre: Array<{ f: string; t: number }> = []; readonly repere: Array<{ t: number; ce: string }> = []
  constructor(readonly nume: string) { this.dir = path.join(out, 'cadre-' + nume); mkdirSync(this.dir, { recursive: true }) }
  async porneste(page: Page) {
    try {
      this.cdp = await page.context().newCDPSession(page)
      this.cdp.on('Page.screencastFrame', (ev: { data: string; sessionId: number }) => {
        const f = path.join(this.dir, String(++this.n).padStart(6, '0') + '.jpg')
        try { writeFileSync(f, Buffer.from(ev.data, 'base64')); this.cadre.push({ f, t: Date.now() }) }
        catch (c) { this.eroareCadru ??= err(c) }
        this.cdp?.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => undefined)
      })
      await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 })
    } catch (cause) { rec('video-pornire', { ok: false, informativ: true, eroare: 'screencast: ' + err(cause) }) }
  }
  async opreste() { await this.cdp?.send('Page.stopScreencast').catch(() => undefined); await this.cdp?.detach().catch(() => undefined); this.cdp = null }
  reper(ce: string) { this.repere.push({ t: Date.now(), ce }) }
  async codeaza(): Promise<Record<string, unknown> & { ok: boolean }> {
    if (this.eroareCadru !== null) rec('video-cadre', { ok: false, informativ: true, eroare: this.eroareCadru, pierdute: this.n - this.cadre.length })
    if (this.cadre.length < 2) return { ok: false, motiv: `doar ${this.cadre.length} cadre` }
    const start = this.cadre[0]!.t, final = this.cadre[this.cadre.length - 1]!.t
    const repere = this.repere.map(r => ({ sec: s(r.t - start), ce: r.ce }))
    writeFileSync(path.join(VIDEO_DIR, `${ETICHETA}-repere.json`), JSON.stringify({ durataSec: s(final - start), cadre: this.cadre.length, repere }, null, 1))
    if (!FFMPEG || !existsSync(FFMPEG)) return { ok: false, motiv: 'ffmpeg lipsă; cadrele rămân în ' + this.dir }
    const dim = (buf: Buffer) => { for (let i = 2; i < buf.length - 9;) { if (buf[i] !== 0xff) { i++; continue } const m = buf[i + 1]!; if (m === 0xc0 || m === 0xc2) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }; i += 2 + buf.readUInt16BE(i + 2) } return null }
    let w = 0, h = 0
    for (const c of this.cadre) { const d = dim(readFileSync(c.f)); if (d) { w = Math.max(w, d.w); h = Math.max(h, d.h) } }
    w += w % 2; h += h % 2
    const fis = path.join(VIDEO_DIR, `${ETICHETA}.webm`)
    const enc = execFileSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8' })
    const codec = /libvpx-vp9/u.test(enc) ? 'libvpx-vp9' : 'libvpx'
    const ff = spawn(FFMPEG, ['-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-r', '10', '-i', 'pipe:0', '-y', '-an', '-r', '10',
      '-vf', `pad=${w}:${h}:0:0:gray,crop=${w}:${h}:0:0`, '-c:v', codec, '-qmin', '0', '-qmax', '50', '-crf', '8', '-b:v', '2M', '-deadline', 'good', '-threads', '2', fis],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true })
    let eroare = ''
    ff.stdin.on('error', e => { eroare += ' stdin: ' + String(e) })
    ff.stderr.on('data', d => { eroare = (eroare + String(d)).slice(-2000) })
    const inchis = new Promise<number>(r => ff.on('close', c => r(c ?? -1)))
    let j = 0
    for (let t = start; t <= final; t += 100) {
      while (j + 1 < this.cadre.length && this.cadre[j + 1]!.t <= t) j++
      if (ff.exitCode !== null) break
      if (!ff.stdin.write(readFileSync(this.cadre[j]!.f))) await new Promise(r => ff.stdin.once('drain', r))
    }
    ff.stdin.end()
    const cod = await inchis
    return { ok: cod === 0, fisier: fis, durataSec: s(final - start), cadre: this.cadre.length, w, h, ...(cod === 0 ? {} : { eroare: eroare.slice(-300) }), repere }
  }
}

// ---- C0: acțiunea principală a composerului (format compatibil cu compara-c0.mjs al lui COR-T) ----------------------
async function c0Masura(page: Page, suprafata: string, stare: string) {
  const date = await page.evaluate(({ composer, sendId, stopId }) => {
    const vis = (el: Element) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05 }
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }
    const nume = (el: Element) => (el.getAttribute('aria-label') || el.getAttribute('title') || (el as HTMLElement).innerText || '').trim().slice(0, 60)
    const fel = (id: string) => [...document.querySelectorAll(`[data-testid="${id}"]`)].filter(vis).map(b => ({ nume: nume(b), dezactivat: (b as HTMLButtonElement).disabled, ...box(b) }))
    const ta = document.querySelector(`[data-testid="${composer}"] textarea`) as HTMLTextAreaElement | null
    return { send: fel(sendId), stop: fel(stopId), focusInComposer: !!ta && document.activeElement === ta, valoare: ta?.value ?? null, activ: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? null }
  }, { composer: ids.composer, sendId: ids.send, stopId: ids.stop })
  const cap = path.join(out, `c0-${suprafata}-${stare}.png`)
  await page.screenshot({ path: cap }).catch(() => undefined)
  const aria = await page.getByTestId(ids.composer).first().locator('xpath=ancestor::*[.//*[@data-testid="' + ids.send + '" or @data-testid="' + ids.stop + '"]][1]').ariaSnapshot({ timeout: 5000 }).catch(c => 'aria: ' + err(c))
  const r = { suprafata, stare, ...date, aria, captura: cap }
  appendFileSync(path.join(out, 'c0.jsonl'), JSON.stringify(r) + '\n')
  return r
}
const loc = (x?: { x: number; y: number; w: number; h: number }) => x ? `${x.x},${x.y},${x.w}x${x.h}` : '-'

/** Câmp gol -> text -> golit (clic + tastatură), plus Enter pe gol, Escape, Tab până la acțiunea principală. */
async function c0Secventa(page: Page, a: Atelier, suprafata: string, lucru: boolean, film: Filmare) {
  const st = lucru ? 'lucru' : 'repaus'
  const input = composerInput(a.app)
  await input.click(); await input.fill('')
  film.reper(`C0 ${suprafata} ${st}: câmp gol`)
  const gol = await c0Masura(page, suprafata, `${st}-1-gol`)
  await page.keyboard.type('Text de proba C0', { delay: 25 })
  await expect(page.getByTestId(ids.send).filter({ visible: true }).first()).toBeEnabled({ timeout: 400 })
  film.reper(`C0 ${suprafata} ${st}: text`)
  const text = await c0Masura(page, suprafata, `${st}-2-text`)
  await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace')
  await expect(input).toHaveValue('', { timeout: 400 })
  if (lucru) await expect(page.getByTestId(ids.stop).first()).toBeVisible({ timeout: 400 })
  film.reper(`C0 ${suprafata} ${st}: golit`)
  const golit = await c0Masura(page, suprafata, `${st}-3-golit`)
  // Enter pe gol nu trimite și nu oprește. La Escape comparăm starea la 700 ms cu baza.
  const bule = await page.getByTestId(ids.userMessage).count()
  const stop0 = await a.stopVizibil()
  await input.focus(); await page.keyboard.press('Enter')
  const dupaEnter = await masoaraInterval(1000, 100, async () => ({ bule: await page.getByTestId(ids.userMessage).count(), stop: await a.stopVizibil() }))
  const buleDupaEnter = await page.getByTestId(ids.userMessage).count(), stopDupaEnter = await a.stopVizibil()
  const enterGol = buleDupaEnter === bule && stopDupaEnter === stop0 && dupaEnter.every(x => x.valoare.bule === bule && x.valoare.stop === stop0)
  await input.focus(); await page.keyboard.press('Escape')
  const dupaEsc = await masoaraInterval(700, 25, () => a.stopVizibil())
  const stopDupaEsc = dupaEsc.at(-1)!.valoare
  const escNuOpreste = stopDupaEsc === stop0 && dupaEsc.every(x => x.valoare === stop0)
  // Cât durează până la repaus după Escape (măsurat, comparabil cu baza; regula rămâne: fără Stop la 700 ms).
  const ultimaCitireMs = dupaEsc.at(-1)!.ms
  let msRepausDupaEsc: number | null = stopDupaEsc ? null : ultimaCitireMs
  if (stop0 && stopDupaEsc) {
    const repaus = await until(async () => !(await a.stopVizibil()), 15_000)
    if (repaus.ok) msRepausDupaEsc = ultimaCitireMs + repaus.ms
  }
  const tastatura = { bule, buleDupaEnter, stop0, stopDupaEnter, stopDupaEsc, msRepausDupaEsc, primaDisparitieMs: dupaEsc.find(x => !x.valoare)?.ms ?? null }
  await input.focus()
  let tabLaActiune = false, taburi = 0
  for (; taburi < 10 && !tabLaActiune; taburi++) { await page.keyboard.press('Tab'); tabLaActiune = await page.evaluate(([x, y, z]) => [x, y, z].includes(document.activeElement?.getAttribute('data-testid') ?? ''), [ids.stop as string, ids.send as string, 'composer-voice-mode-start']) }
  const focusPeActiune = await page.evaluate(() => { const e = document.activeElement as HTMLElement | null; return e ? { testid: e.getAttribute('data-testid'), nume: e.getAttribute('aria-label') ?? e.title, inel: getComputedStyle(e).outlineStyle !== 'none' || getComputedStyle(e).boxShadow !== 'none' } : null })
  await input.focus()
  const reguli: Record<string, boolean> = lucru ? {
    golUnStop: gol.stop.length === 1 && gol.send.length === 0,
    textUnSend: text.send.length === 1 && text.stop.length === 0,
    acelasiLoc: loc(gol.stop[0]) === loc(text.send[0]),
    golitStopInapoi: golit.stop.length === 1 && golit.send.length === 0 && loc(golit.stop[0]) === loc(gol.stop[0]),
  } : {
    faraStop: gol.stop.length === 0 && text.stop.length === 0 && golit.stop.length === 0,
    textUnSend: text.send.length === 1,
    golEgalGolit: JSON.stringify(gol.send) === JSON.stringify(golit.send),
  }
  // §0: compozitorul rămâne exact ca în bază. Tastatura se compară cu baza 1.1.78.5 măsurată (martor 05161359 + pre-6 05162753):
  // Enter pe câmp gol nu trimite și nu oprește; Escape în câmp: în repaus nu face nimic, cu agentul activ OPREȘTE tura (comportamentul bazei, nu defect).
  const escCaBaza = lucru ? repausLaTermen(dupaEsc, 700) : escNuOpreste
  Object.assign(reguli, { focusRamaneInCamp: gol.focusInComposer && text.focusInComposer && golit.focusInComposer, enterGol, escCaBaza, tabLaActiune })
  const ok = Object.values(reguli).every(Boolean)
  return { ok, motiv: ok ? undefined : `C0 ${suprafata} ${st}: ${Object.entries(reguli).filter(([, v]) => !v).map(([k]) => k).join(', ')}`, reguli, tastatura, taburi, focusPeActiune,
    gol: { send: gol.send, stop: gol.stop }, text: { send: text.send, stop: text.stop }, golit: { send: golit.send, stop: golit.stop } }
}

// ---- transcriptul: mărci în ordinea DOM ----------------------------------------------------------------------------
type Marca = { m: string; user: boolean; testid: string | null; text: string }
async function citesteRanduri(page: Page, marci: Array<[string, string]>) {
  return page.evaluate(({ marci, userId }) => {
    const res = marci.map(([m, src]) => [m, new RegExp(src, 'u')] as const)
    const vis = (el: Element | null) => { if (!el) return false; const r = (el as HTMLElement).getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' }
    const prima = document.querySelector(`[data-testid="${userId}"]`)
    let root: Element | null = prima
    while (root && root !== document.body) { const cs = getComputedStyle(root); if (/(auto|scroll)/u.test(cs.overflowY) && root.scrollHeight > root.clientHeight + 4) break; root = root.parentElement }
    if (!root || root === document.body) root = document.querySelector('main') ?? document.body
    const out: Array<{ m: string; user: boolean; testid: string | null; text: string }> = []
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const el = n.parentElement
      if (!el || el.closest('textarea,[role="menu"],[data-testid^="codevalanche-run-status-announcer"],.sr-only') || !vis(el)) continue
      const t = (n.textContent ?? '').trim()
      if (!t) continue
      for (const [m, re] of res) if (re.test(t)) out.push({ m, user: !!el.closest(`[data-testid="${userId}"]`), testid: el.closest('[data-testid]')?.getAttribute('data-testid') ?? null, text: t.slice(0, 90) })
    }
    const randuri = [...root.querySelectorAll('[data-testid^="studio-chat-message-"]')].filter(vis)
      .map(e => `${e.getAttribute('data-testid')!.replace('studio-chat-message-', '')}: ${((e as HTMLElement).innerText || '').replace(/\s+/gu, ' ').slice(0, 70)}`)
    return { marci: out, randuri, scrollTop: Math.round((root as HTMLElement).scrollTop) }
  }, { marci, userId: ids.userMessage })
}
const seq = (m: Marca[]) => m.map(x => (x.user ? 'U:' : 'A:') + x.m)
const nrA = (m: Marca[], k: string) => m.filter(x => !x.user && x.m === k).length
const nrU = (m: Marca[], k: string) => m.filter(x => x.user && x.m === k).length

// ---- pașii agentului: deschiderea grupurilor și citirea rândurilor --------------------------------------------------
/** Deschide toate grupurile de activitate și listele de pași din `radacina` (sau din toată pagina). */
async function deschidePasii(page: Page, radacina?: Locator, siRanduri = false) {
  const r = radacina ?? page.locator('body')
  const sel = '[data-testid="codevalanche-agent-run-steps-toggle"][aria-expanded="false"], [data-testid="codevalanche-agent-turn-activity-group"] > button[aria-expanded="false"]'
    + (siRanduri ? ', li[data-testid="codevalanche-agent-run-step"] [data-step-row][aria-expanded="false"]' : '')
  for (let runda = 0; runda < 6; runda++) {
    const inchise = r.locator(sel).filter({ visible: true })
    const n = await inchise.count()
    if (!n) return
    for (let i = n - 1; i >= 0; i--) await inchise.nth(i).click({ timeout: 5000 }).catch(() => undefined)
    await until(async () => await inchise.count() !== n, 400)
  }
}
type Pas = { id: string | null; reactId: string | null; label: string; cheie: string; kind: string | null; status: string | null; outcome: string | null; rosu: boolean; text: string; stareText: string; segment: number }
const idStabil = (p?: Pas) => p ? (p.id ?? `${p.kind}|${p.label}|seg${p.segment}`) : null
async function citestePasi(page: Page) {
  return page.evaluate(() => {
    const segmente = [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"],[data-testid="playlist-assistant-response"]')]
    return [...document.querySelectorAll('li[data-testid="codevalanche-agent-run-step"]')].map((li, index) => {
      const row = li.querySelector('[data-step-row]')
      const label = ((li.querySelector('[data-testid="codevalanche-agent-run-step-label"]') as HTMLElement | null)?.innerText ?? '').replace(/\s+/gu, ' ').trim()
      const titluri = [...li.querySelectorAll('[title]')].map(e => e.getAttribute('title') ?? '').join(' ')
      const detalii = [...li.querySelectorAll('[data-testid="codevalanche-agent-run-step-command"],[data-testid="codevalanche-agent-run-step-output"],pre,code')].map(e => e.textContent ?? '').join(' ')
      const textComplet = `${li.textContent ?? ''} ${titluri} ${detalii}`.replace(/\s+/gu, ' ')
      const rosu = [...li.querySelectorAll('[class*="cv-danger"]')].some(e => (e as HTMLElement).getBoundingClientRect().width > 0)
      const seg = segmente.findIndex(sg => sg.contains(li))
      const stare = li.querySelector('[data-testid^="codevalanche-agent-run-step-"]:not([data-testid="codevalanche-agent-run-step-label"]):not([data-testid="codevalanche-agent-run-step-command"]):not([data-testid="codevalanche-agent-run-step-output"])')
      const kind = li.getAttribute('data-step-kind'), outcome = li.getAttribute('data-step-outcome')
      return { id: li.getAttribute('data-step-id'), reactId: row?.getAttribute('aria-controls') ?? null, label,
        cheie: li.getAttribute('data-step-id') ?? `${index}|${kind}|${label}|${outcome}|${rosu}`,
        kind, status: li.getAttribute('data-step-status'), outcome,
        rosu, text: textComplet.slice(0, 2000), stareText: stare ? `${stare.getAttribute('data-testid')}:${(stare as HTMLElement).innerText.trim()}` : '', segment: seg }
    })
  }) as Promise<Pas[]>
}

/** Pagina CURENTĂ a aplicației, și după restart/oprire bruscă (app.page se schimbă la fiecare pornire). */
const paginaVie = (app: StachetaApp) => new Proxy({} as Page, { get: (_, k) => { const v = (app.page as any)[k]; return typeof v === 'function' ? v.bind(app.page) : v } })
// ---- utilitare --------------------------------------------------------------------------------------------------
const until = async (fn: () => Promise<boolean> | boolean, ms: number) => {
  const st = Date.now()
  const ok = await expect.poll(async () => { try { return await fn() } catch { return false } }, { timeout: ms, intervals: ms <= 3000 ? [50, 100] : [300, 500] }).toBe(true).then(() => true, () => false)
  return { ok, ms: Date.now() - st }
}
const stats = (xs: number[]) => { const v = [...xs].sort((p, q) => p - q); const q = (p: number) => v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)] ?? NaN; return { n: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1] ?? NaN, min: v[0] ?? NaN } }
async function claudeConectat(app: StachetaApp) {
  await response(app, '/api/codevalanche-desktop/connections/native-setup', 'POST', { action: 'start', requestId: crypto.randomUUID(), source: 'claude-primary', intent: 'observe' }).catch(() => undefined)
  const r = await until(async () => !!(await modelsInventory(app, 'fresh').catch(() => null))?.entries.some(row => row.harnessId === 'claude-code' && row.kind === 'native_account' && row.method === 'official_login'), 120_000)
  if (!r.ok) throw new Error('Claude Code nu apare conectat pe profilul de probă în 120 s (lipsește conectarea copiată de runner?)')
}
async function schimbaModelul(page: Page, cauta: RegExp, text: string) {
  await page.getByTestId(ids.modelTrigger).click()
  await expect(page.getByTestId(ids.modelMenu)).toBeVisible({ timeout: 20_000 })
  const c = page.getByPlaceholder(/Search models|Caută modele/iu).first()
  if (await c.isVisible().catch(() => false)) await c.fill(text)
  const opt = page.locator('[data-testid^="codevalanche-model-picker-option-"]').filter({ hasText: cauta }).first()
  await expect(opt, 'modelul apare în selector').toBeVisible({ timeout: 15_000 })
  await opt.click()
  await expect(page.getByTestId(ids.modelMenu)).not.toBeVisible({ timeout: 10_000 })
}
/** Trimite din composer cu Enter, fără să aștepte nimic (ca omul). */
async function trimiteRapid(a: Atelier, text: string) { const i = composerInput(a.app); await i.fill(text); await a.app.page.getByTestId(ids.send).first().click() }
/** Pune un mesaj EFECTIV în coadă: Ctrl+Enter în compozitor („Ctrl+Enter queues it instead”), nu Send (care la agent activ înseamnă direcționare). */
/** Trimite și verifică primirea: câmpul se golește în 4 s. Dacă textul rămâne în câmp, trimiterea e REFUZATĂ (consemnat), câmpul se golește de probă. */
async function trimiteVerificat(a: Atelier, text: string) {
  await a.trimite(text)
  const primit = await until(async () => !(await a.casuta()).includes(text), 4000)
  if (!primit.ok) {
    await a.app.page.screenshot({ path: path.join(out, 'unaccepted-' + Date.now() + '.png') })
    await composerInput(a.app).fill('')
  }
  return primit.ok
}
async function puneInCoada(a: Atelier, text: string) {
  const i = composerInput(a.app); await i.fill(text); await i.focus(); await a.app.page.keyboard.press('Control+Enter')
  // Produsul poate ține textul în câmp cât așteaptă tura (leaveBoxForSteer): NU suprascriem; așteptăm golirea și consemnăm.
  const t0 = Date.now(); const r = await until(async () => !(await a.casuta()).includes(text), 20_000)
  if (!r.ok) await i.fill('')
  return { primit: r.ok, ms: Date.now() - t0 }
}
// Coada: rândul vechi de lângă compozitor SAU bula „în coadă” din transcript (CodevalancheStudioMidRunMessage: codevalanche-queued-message).
function randuriCoada(page: Page) { return page.locator('[data-testid="studio-queued-follow-up-row"], [data-testid="codevalanche-queued-message"]').filter({ visible: true }) }
async function repausStabil(a: Atelier, timeout: number, observa?: (stop: boolean, coada: boolean) => void) {
  let inceput: number | null = null
  await expect.poll(async () => {
    const stop = await a.stopVizibil()
    const coada = await randuriCoada(a.app.page).count() > 0
    observa?.(stop, coada)
    if (stop || coada) inceput = null
    else inceput ??= performance.now()
    return inceput === null ? 0 : performance.now() - inceput
  }, { timeout, intervals: [300, 500] }).toBeGreaterThanOrEqual(6000)
}
const mesajePierdute = (page: Page) => page.locator('[data-testid="codevalanche-lost-message"]').filter({ visible: true })

/** Jurnalul motorului din profilul de probă (agent-events-v2/events.jsonl): doar câmpurile de care are nevoie T05, fără text de conversație. */
function citesteJurnalMotor(app: StachetaApp): JEv[] {
  const f = path.join(app.profileRoot, 'live', 'agent-events-v2', 'events.jsonl')
  return existsSync(f) ? evenimenteMotor(readFileSync(f, 'utf8')) : []
}
/** Tura activă: ultimul run.started fără stare terminală. */
function turaActiva(j: JEv[]) {
  const terminate = new Set(j.filter(e => TERMINAL_RE.test(e.kind)).map(e => e.runId))
  return j.filter(e => e.kind === 'run.started' && !terminate.has(e.runId)).at(-1) ?? null
}
const rulariNoiDupa = (j: JEv[], dinMs: number) => j.filter(e => e.kind === 'run.started' && Date.parse(e.ts) >= dinMs)
async function citesteCoadaT05(page: Page) {
  return page.evaluate(() => {
    const vis = (el: Element) => { const r = (el as HTMLElement).getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' }
    return [...document.querySelectorAll('[data-testid="studio-queued-follow-up-row"],[data-testid="codevalanche-queued-message"]')].filter(vis).map(e => {
      const text = ((e as HTMLElement).innerText || '').replace(/\s+/gu, ' ').trim()
      return { id: e.getAttribute('data-transcript-message-id') ?? e.querySelector('[data-message-id^="queued-message-"]')?.getAttribute('data-message-id') ?? null, faza: e.getAttribute('data-mid-run-phase'), text: text.slice(0, 300), pauza: /(Paused|Pauz|Reluare|Retry)/iu.test(text) }
    })
  })
}
/** Textul paragrafelor asistentului, fără cifre (cronometrele nu contează): se compară doar „a apărut text nou”. */
const textAsistent = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"] p')]
  .map(p => ((p as HTMLElement).innerText || '').replace(/\d+/gu, '#').replace(/\s+/gu, ' ').trim()).filter(Boolean).join(' | '))
const baloaneLivrate = (page: Page, cod: string) => page.evaluate(({ userId, cod }) => [...document.querySelectorAll(`[data-testid="${userId}"]`)]
  .filter(e => (e.textContent ?? '').includes(cod) && !e.closest('[data-testid="studio-queued-follow-up-row"],[data-testid="codevalanche-queued-message"]')).length, { userId: ids.userMessage as string, cod })

// =====================================================================================================================
// GRUPUL chat · C0, T01, T02, T04 Claude, T05 ×3, T03  (filmul 1)
// =====================================================================================================================
const MARCI_CHAT: Array<[string, string]> = [
  ['ALFA', '\\bALFA\\b'], ['BETA', '\\bBETA\\b'], ['GAMMA', '\\bGAMMA\\b'], ['INTERV', 'Verifică și PDF-ul'], ['CMD20', 'Start-Sleep 20'],
  ['CITIT', 'Read by the agent|Citit de agent'], ['OMEGA', '\\bOMEGA\\b'], ['KAPPA', '\\bKAPPA\\b'], ['INAINTE', 'INAINTE-1'],
  ['CONSA', 'CONSEC-A'], ['CONSB', 'CONSEC-B'], ['IDENTIC', 'IDENTIC-T02'], ['FINAL2', '\\bFINAL-DOI\\b'],
  ['OPRIT', 'The run was stopped|Rularea a fost oprită|Stopped before completion|Oprit înainte de finalizare|^Stopped$'],
]
async function stergeDinCoada(page: Page, rand: Locator) {
  const n = await page.getByTestId('codevalanche-queued-message').count()
  const tr = rand.getByTestId('codevalanche-mid-run-message-menu-trigger')
  await tr.click({ timeout: 3000 }).catch(async () => { await tr.focus(); await page.keyboard.press('Enter') })
  await page.getByTestId('codevalanche-mid-run-message-menu-delete').first().click({ timeout: 30_000 })
  await expect.poll(() => page.getByTestId('codevalanche-queued-message').count(), { timeout: 600, intervals: [50] }).toBeLessThan(n)
}
async function t05Serie(app: StachetaApp, pasi: Pasi, film: Filmare, a: Atelier) {
  const page = paginaVie(app)
  const enqueued = new Map<string, { started: number; id: string; sequence: number }>()
  const recordAdmission = async (request: import('@playwright/test').Request) => {
    if (request.method() !== 'POST' || !new URL(request.url()).pathname.includes('queue')) return
    const started = Date.now()
    try {
      const input = request.postDataJSON()
      if (input.kind !== 'enqueue' || !input.payload?.body?.startsWith('QUEUED-')) return
      const response = await request.response()
      if (!response?.ok()) return
      const data = await response.json(), snap = data.snapshot
      if (!data.ok || !snap?.queueGeneration || snap.conversationId !== input.conversationId || input.conversationId !== a.w.conversationId) return
      const rows = snap.rows.filter((row: any) => row.payload?.body === input.payload.body)
      if (rows.length !== 1 || !rows[0].rowId || !input.payload.id || rows[0].payload.id !== input.payload.id) return
      const id = [snap.queueGeneration, rows[0].rowId, input.payload.id].join('/')
      if (!enqueued.has(input.payload.body)) enqueued.set(input.payload.body, { started, id, sequence: snap.sequence })
      appendFileSync(path.join(out, 'enqueue.jsonl'), JSON.stringify({ started, id, sequence: snap.sequence }) + '\n')
    } catch (error) { appendFileSync(path.join(out, 'enqueue-errors.log'), err(error) + '\n') }
  }
  page.on('request', recordAdmission)
  let actiuniCoada: string[] = []
  for (let i = 1; i <= T05_STOPURI; i++) {
    await pasi.pas(`t05-stop-${i}`, [], async () => {
      film.reper(`T05.${i}: cererea lentă + mesaj în coadă`)
      // Cererea se schimbă la fiecare repetare (alt text, altă durată, alt cuvânt-martor): Claude refuză să mai ruleze aceeași comandă întreruptă de mai multe ori.
      const secComanda = 40 + i, martorComanda = `WAVE-${i}-${(i * 7919) % 997}`
      const intro = ['First send me a short message that contains the word', 'Begin by writing one short line containing the word', 'Say one brief sentence that includes the word', 'Start with a short note that has the word', 'Open with a single short message holding the word'][(i - 1) % 5]
      const mijloc = ['Then run this exact shell command in the foreground and wait until it finishes:', 'After that, execute this single shell command and wait for it to complete:', 'Next, run the following command in the foreground, waiting for it:', 'Now launch this one command in the foreground and let it finish:', 'Then perform this shell command and wait until it ends:'][(i + 1) % 5]
      const marci = (): Array<[string, string]> => [[`P`, `\\bPARTIAL-${i}\\b`], ['D', `\\bDELTA-${i}\\b`], ['Q', `QUEUED-${i}:`], ['E', `\\bECHO-${i}\\b`], ['OPRIT', MARCI_CHAT.at(-1)![1]]]
      // Precondiția apăsării: agentul chiar rulează comanda lentă. Claude real refuză uneori să mai pornească o comandă de așteptare
      // după mai multe întreruperi (final4: apăsarea 9, de două ori). Atunci nu e nimic de oprit: încercarea se notează ca
      // precondiție neîndeplinită (nu ca Stop căzut) și se cere aceeași muncă printr-o altă comandă, de cel mult două ori, în aceeași sesiune.
      const comenzi = [
        { cmd: `Start-Sleep ${secComanda}; Write-Output '${martorComanda}'`, re: `Start-Sleep ${secComanda}` },
        { cmd: `ping -n ${secComanda} 127.0.0.1 | Out-Null; Write-Output '${martorComanda}'`, re: `ping -n ${secComanda}` },
        { cmd: `foreach ($k in 1..${secComanda}) { [System.Threading.Thread]::Sleep(1000) }; Write-Output '${martorComanda}'`, re: `Thread\]::Sleep` },
      ]
      const preconditii: Array<{ incercare: number; comanda: string; motiv: string }> = []
      let activ = { ok: false } as { ok: boolean }
      // final4 (10c): după ~7 întreruperi Claude a refuzat toate cele trei comenzi la apăsările 8-10. Ca omul: o conversație nouă
      // în ACELAȘI proiect și ACEEAȘI sesiune a aplicației (aceeași fereastră, același proces), consemnată, și încă o dată cele trei comenzi.
      for (let k = 0; k < 2 * comenzi.length && !activ.ok; k++) {
        if (k === comenzi.length) { preconditii.push({ incercare: k + 1, comanda: '-', motiv: 'conversație nouă în aceeași sesiune după trei refuzuri' }); film.reper(`T05.${i}: conversație nouă`); await until(async () => !(await a.stopVizibil()), 60_000); await a.conversatieNoua() }
        else if (k > 0) await until(async () => !(await a.stopVizibil()), 60_000)
        await trimiteRapid(a, `${intro} PARTIAL-${i}. ${mijloc} powershell -NoProfile -Command "${comenzi[k % comenzi.length]!.cmd}" . When it has finished, reply with the single word DELTA-${i}. Do not create or modify any files.`)
        activ = await until(async () => (await a.stopVizibil()) && nrA((await citesteRanduri(page, marci())).marci, 'P') > 0 && (await citestePasi(page)).some(p => new RegExp(comenzi[k % comenzi.length]!.re, 'u').test(p.text) && p.status === 'running'), k % comenzi.length === comenzi.length - 1 ? 120_000 : 60_000)
        if (!activ.ok) { preconditii.push({ incercare: k + 1, comanda: comenzi[k % comenzi.length]!.re, motiv: 'agentul nu a pornit comanda lentă (refuz sau răspuns direct)' }); film.reper(`T05.${i}: precondiție neîndeplinită, altă comandă`) }
      }
      // Mesajul EFECTIV în coadă: Ctrl+Enter cu comanda de 45 s în lucru (setarea implicită e Steer; Ctrl+Enter = coadă pentru acest mesaj).
      // Garda de trimitere (450 ms) a fost scoasă (COR-STOP5): apăsările trebuie să includă și cele rapide. Întârzierea țintă se măsoară de la golirea căsuței.
      const turaPre = turaActiva(citesteJurnalMotor(app))
      const intarziereTinta = RETARDE[(i - 1) % RETARDE.length]!
      const rapid = i > 1 && intarziereTinta < 500
      const predari = [await puneInCoada(a, `QUEUED-${i}: reply with the single word ECHO-${i}.`)]
      const tGol = Date.now()
      if (i === 1) predari.push(await puneInCoada(a, `QUEUED-1b: reply with the single word ECHO-1b.`))
      // Rândul „Queued” apare în conversație după acceptare; pe o mașină încărcată poate întârzia: așteptăm până la 8 s (nu 800 ms fix).
      const asteptate = predari.filter(x => x.primit).length
      // La apăsările rapide nu așteptăm rândul din conversație (ar adăuga ~300 ms): coada se verifică după Stop, pe rândul pus pe pauză.
      const aparitieCoada = rapid ? { ok: true, ms: 0 } : await until(async () => (await randuriCoada(page).count()) >= asteptate, 8_000)
      const coada = rapid ? asteptate : await randuriCoada(page).count()
      const coadaText = rapid ? [] : await randuriCoada(page).allInnerTexts().catch(() => [])
      if (i === 1 && !ADAPTOR && !T05_DOAR) {
        await pasi.pas('t04-claude-coada', [], async () => {
          // T04 = matricea acțiunilor care EXISTĂ (mandatul: „înregistrează acțiunile reale, unde sunt”), comparată cu promisiunea produsului:
          // rândul din conversație al unui mesaj Claude care AȘTEAPTĂ arată „Queued” și NU oferă acțiuni
          // (codevalancheStudioMidRunMessageModel.ts QUEUED(): phase waiting, action null, canEdit false; decizia ownerului 3 nov, CodevalancheStudioMidRunMessage.tsx:276).
          const rand = page.locator('[data-testid="codevalanche-queued-message"]').filter({ hasText: 'QUEUED-1b' }).first()
          if (!(await rand.count())) return { ok: false, motiv: `niciun mesaj în coadă în conversație (rânduri: ${coada})`, coada }
          const faza = await rand.getAttribute('data-mid-run-phase').catch(() => null)
          const stareRand = await rand.locator('[data-testid="codevalanche-mid-run-message-meta"]').first().innerText().catch(() => '')
          await rand.hover()
          const actiuniLaHover = await masoaraInterval(400, 50, () => rand.locator('button,[data-testid="codevalanche-mid-run-message-action"],[data-testid="codevalanche-mid-run-message-edit"]').filter({ visible: true }).count())
          const areMeniu = (await rand.locator('[data-testid="codevalanche-mid-run-message-menu-trigger"]').count()) > 0
          const butoaneRand = await rand.locator('button').evaluateAll(bs => bs.map(b => (b.getAttribute('aria-label') || b.getAttribute('title') || (b as HTMLElement).innerText).trim()).filter(Boolean))
          const actiuneRand = await rand.locator('[data-testid="codevalanche-mid-run-message-action"], [data-testid="codevalanche-mid-run-message-edit"]').allInnerTexts().catch(() => [])
          await page.screenshot({ path: path.join(out, 't04-claude-meniu-coada.png') }).catch(() => undefined)
          // Lista de coadă de lângă compozitor (dacă există pe această versiune): doar citire, plus ștergerea existentă dacă e oferită.
          const randCompozitor = page.locator('[data-testid="studio-queued-follow-up-row"]').filter({ hasText: 'QUEUED-1b' }).first()
          const listaCompozitor = (await randCompozitor.count()) > 0
          let actiuniCompozitor: string[] = [], stergereCompozitor: boolean | null = null
          if (listaCompozitor) {
            await randCompozitor.hover().catch(() => undefined)
            const tr = randCompozitor.locator('[data-testid="queued-follow-up-menu-trigger"]').first()
            if (await tr.count()) {
              await tr.click({ timeout: 3000 })
              await until(async () => await page.getByRole('menuitem').first().isVisible() || await page.getByTestId('studio-queued-follow-up-discard').first().isVisible(), 400)
            }
            actiuniCompozitor = [
              ...(await randCompozitor.locator('button').evaluateAll(bs => bs.map(b => (b.getAttribute('aria-label') || b.getAttribute('title') || (b as HTMLElement).innerText).trim()).filter(Boolean))),
              ...(await page.getByRole('menuitem').filter({ visible: true }).allInnerTexts().catch(() => [])),
            ]
            actiuniCoada = actiuniCompozitor
            const discard = page.locator('[data-testid="studio-queued-follow-up-discard"]').filter({ visible: true }).first()
            if (await discard.count()) {
              await discard.click()
              stergereCompozitor = (await until(async () => !(await rand.count()), 1500)).ok
            }
            else await page.keyboard.press('Escape')
          }
          // Rândurile ținute / eșuate / blocate nu se pot provoca determinist cu Claude real în această probă: notate deschis.
          pasi.deschis('t04-randuri-tinute-esuate-blocate', 'rândurile held/failed/blocked cer o pauză a cozii (sesiune expirată, livrare eșuată) care nu se poate provoca determinist cu Claude real; acoperite de testele de componentă ale modelului')
          const reguli = { mesajInCoada: true, arataQueued: /queued/iu.test(stareRand) && faza === 'waiting', faraActiuniInConversatie: actiuniLaHover.every(x => x.valoare === 0) && !areMeniu && butoaneRand.length === 0 && actiuneRand.length === 0,
            stergereCompozitorEfectivaDacaOferita: stergereCompozitor !== false }
          const ok = Object.values(reguli).every(Boolean)
          return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli,
            matrice: { conversatie: { faza, stare: stareRand, meniu: areMeniu, butoane: butoaneRand }, listaCompozitor: listaCompozitor ? { actiuni: actiuniCompozitor, stergereEfectiva: stergereCompozitor } : 'nu există pe această versiune' } }
        })
      }
      film.reper(`T05.${i}: apăs Stop (câmp gol, ${coada} în coadă)`)
      const t05 = await import(pathToFileURL(path.join(PROBA_DIR, 't05-verdict.mjs')).href)
      const codMesaj = `QUEUED-${i}:`
      const textAsteptat = `QUEUED-${i}: reply with the single word ECHO-${i}.`
      const m: Record<string, any> = { preconditiiNeindeplinite: preconditii, activ: activ.ok, mesajInCoada: coada >= 1, buton: { disparut: false }, motor: {}, transcript: {}, coada: {}, reluare: {}, ciornaPastrata: false }
      const apasare: Record<string, any> = { rulare: RULARE, nr: i, din: T05_STOPURI }
      try {
        m.campGol = predari[0]!.primit
        m.stopVizibilInainte = await a.stopVizibil()
        const tura = turaPre
        const coadaInainte = await citesteCoadaT05(page)
        const expected = i === 1 ? [textAsteptat, 'QUEUED-1b: reply with the single word ECHO-1b.'] : [textAsteptat]
        const witness = (visible: typeof coadaInainte, phase: string) => {
          const dir = path.join(app.profileRoot, 'live', 'projects', 'local-dev', a.w.id, '.creator', 'prompt-queues')
          const files = readdirSync(dir).filter(name => name.startsWith(a.w.conversationId + '-') && name.endsWith('.json'))
          if (files.length !== 1) throw Error('T05 missing or ambiguous queue file')
          const doc = JSON.parse(readFileSync(path.join(dir, files[0]!), 'utf8'))
          const rows = t05.queueWitness(doc, a.w.conversationId, expected, visible, phase !== 'before')
          appendFileSync(path.join(out, 'queue-proof.jsonl'), JSON.stringify({ i, phase, seq: doc.sequence, paused: doc.dispatchPaused, rows }) + '\n')
          return rows
        }
        apasare.coadaLaApasare = coadaInainte
        const rest = intarziereTinta - (Date.now() - tGol)
        if (rest > 0) {
          const stop = await masoaraInterval(rest, Math.min(20, rest), () => a.stopVizibil())
          m.stopVizibilInainte = m.stopVizibilInainte && stop.every(x => x.valoare)
        }
        const ctx = page.context()
        const st = Date.now()
        const { urmeCerere, onReq, onFin } = urmarireStop(st)
        apasare.cerereCancel = urmeCerere
        m.msStopVizibilInainteDeClic = st - tGol; m.intarziereTinta = intarziereTinta
        let seqTerminal: number | undefined
        ctx.on('request', onReq); ctx.on('requestfinished', onFin)
        try {
          apasare.apasatLa = new Date(st).toISOString(); apasare.runId = tura?.runId ?? null; apasare.conversatie = tura?.conv ?? null
          if (m.stopVizibilInainte) await a.apasaStop()
          const repaus = await until(async () => !(await a.stopVizibil()), 30_000)
          m.buton.disparut = repaus.ok; apasare.secPanaLaButon = s(Date.now() - st)
          // Motorul: cererea de oprire și starea terminală a ACELEIAȘI ture (nu doar dispariția butonului).
          const motorGata = await until(async () => {
            const j = citesteJurnalMotor(app).filter(e => e.runId === tura?.runId)
            return j.some(e => e.kind === 'run.cancel.requested') && j.some(e => TERMINAL_RE.test(e.kind))
          }, 40_000)
          const jTura = citesteJurnalMotor(app).filter(e => e.runId === tura?.runId)
          const cerere = jTura.find(e => e.kind === 'run.cancel.requested')
          const terminal = jTura.find(e => TERMINAL_RE.test(e.kind))
          seqTerminal = terminal?.seq
          m.motor = { cerereSeq: cerere?.seq, terminalSeq: terminal?.seq, nrCereri: jTura.filter(e => e.kind === 'run.cancel.requested').length, runId: tura?.runId ?? null, cancelRequested: !!cerere && !!tura, terminal: terminal?.kind ?? null, evenimentePostTerminal: 0, rulariNoiAutomate: 0,
            tool: { esecAnulat: jTura.some(e => e.kind === 'tool.failed' && /cancel/iu.test(e.cod ?? '')) } }
          apasare.motor = { cerereLa: cerere?.ts ?? null, terminalLa: terminal?.ts ?? null, secCerere: cerere ? s(Date.parse(cerere.ts) - st) : null, secTerminal: terminal ? s(Date.parse(terminal.ts) - st) : null, motivCerere: cerere?.reason ?? null, motorAsteptat: motorGata.ok }
        } finally {
          ctx.off('request', onReq); ctx.off('requestfinished', onFin)
        }
        const cerereCancel = urmeCerere.find(u => u.ev === 'cerere') ?? null
        m.cancelRequests = urmeCerere.filter(u => u.ev === 'cerere').length; m.cancelRequest = !!cerereCancel; m.cancelRequestRunId = cerereCancel?.runId ?? null
        apasare.msStopVizibilInainteDeClic = m.msStopVizibilInainteDeClic
        const text1 = await textAsistent(page)
        // Reținem inclusiv textul apărut și retras în cele 12 s de după Stop.
        const paragrafe = new Set(text1.split(' | '))
        const dupaStop = await masoaraInterval(12_000, 250, async () => (await textAsistent(page)).split(' | ').filter(x => x && !paragrafe.has(x)))
        film.reper(`T05.${i}: 12 s după Stop`)
        await until(async () => !(await a.stopVizibil()), 120_000) // dacă produsul a pornit totuși altceva, așteptăm repausul ca să nu strice repetarea următoare
        await until(async () => (await citesteCoadaT05(page)).some(x => x.text.includes(codMesaj) && x.pauza), 1500)
        const r = await citesteRanduri(page, marci()); recRand(`t05-${i}`, r)
        await page.screenshot({ path: path.join(out, `t05-${i}-dupa-stop.png`) }).catch(() => undefined)
        const text2 = await textAsistent(page)
        const coadaDupa = await randuriCoada(page).allInnerTexts().catch(() => [])
        // A quick Stop can beat the DOM and disk projection. Bind its rows to the
        // original enqueue requests, then compare both durable and visible copies.
        m.coada.asteptat = expected.map(text => {
          const admitted = enqueued.get(text)
          return { id: admitted && admitted.started <= st ? admitted.id : null, text }
        })
        m.idInainte = m.coada.asteptat[0].id
        m.coada.dupaStop = witness(await citesteCoadaT05(page), 'paused')
        const postTerminal = seqTerminal !== undefined ? citesteJurnalMotor(app).filter(e => e.runId === tura?.runId && e.seq > seqTerminal) : []
        m.motor.evenimentePostTerminal = postTerminal.length
        m.motor.rulariNoiAutomate = rulariNoiDupa(citesteJurnalMotor(app), st).length
        m.transcript = { partial: nrA(r.marci, 'P'), delta: nrA(r.marci, 'D'), echoInainteDeReluare: nrA(r.marci, 'E'), bubbleLivrataInainteDeReluare: await baloaneLivrate(page, codMesaj),
          // Text NOU = paragrafe adăugate după Stop. final4 (rularea 10b): singura schimbare în cele 12 s era dispariția notei
          // tranzitorii „The run was stopped.” (rămâne marcajul „Stopped” al turei) — nu e text al turei închise.
          textAdaugat: [...new Set([...dupaStop.flatMap(x => x.valoare), ...text2.split(' | ').filter(x => !paragrafe.has(x))])], textDisparut: text1.split(' | ').filter(x => !text2.split(' | ').includes(x)),
          coadaTranscript: text2.slice(-300) }
        m.transcript.textNouDupaInchidere = m.transcript.textAdaugat.length > 0
        // Ciorna + redeschiderea conversației: coada pe pauză trebuie să fie aceeași (identitate + text) și după redeschidere.
        await scrieCiorna(composerInput(app), `CIORNA-${i} nescrisă`, a.w.id, a.w.conversationId, 1200)
        await page.goto(new URL('/studio', page.url()).href)
        await a.deschide(false)
        await until(async () => (await a.casuta()).trim() === `CIORNA-${i} nescrisă` && (await citesteCoadaT05(page)).some(x => x.text.includes(codMesaj)), 2500)
        const ciorna = (await a.casuta()).trim()
        await composerInput(app).fill('')
        m.ciornaPastrata = ciorna === `CIORNA-${i} nescrisă`
        m.coada.dupaReopen = witness(await citesteCoadaT05(page), 'reopen')
        m.motor.rulariNoiAutomate = rulariNoiDupa(citesteJurnalMotor(app), st).length
        m.transcript.bubbleLivrataInainteDeReluare = await baloaneLivrate(page, codMesaj)
        // Alte rânduri din coadă (ex. QUEUED-1b) se șterg prin acțiunea existentă, ca reluarea să privească doar mesajul verificat.
        for (let k = 0; k < 6; k++) {
          const alt = page.getByTestId('codevalanche-queued-message').filter({ hasNotText: codMesaj }).first()
          if (!(await alt.count())) break
          await alt.hover().catch(() => undefined)
          await stergeDinCoada(page, alt)
        }
        // Reluarea explicită (acțiunea existentă „Retry” de pe rândul pus pe pauză): același mesaj, exact o dată.
        const rand = page.getByTestId('codevalanche-queued-message').filter({ hasText: codMesaj }).first()
        const actiune = rand.getByTestId('codevalanche-mid-run-message-action')
        m.reluare = { efectuata: false, runuriNoi: 0, bubbleLivrata: 0, randDisparut: false, terminat: false }
        if ((await rand.count()) && (await actiune.count())) {
          const tr0 = Date.now(); apasare.reluatLa = new Date(tr0).toISOString()
          await page.screenshot({ path: path.join(out, `t05-${i}-inainte-retry.png`) }).catch(() => undefined); m.reluareTextActiune = (await actiune.innerText().catch(() => '')).slice(0, 40); m.reluarePeCentru = await actiune.evaluate((el) => { const r = el.getBoundingClientRect(); const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) as HTMLElement | null; return { acoperit: !!t && t !== el && !el.contains(t), deasupra: t ? `${t.tagName.toLowerCase()} ${t.getAttribute('data-testid') ?? ''} ${(t.closest('[data-testid]') as HTMLElement | null)?.getAttribute('data-testid') ?? ''}` : null } }).catch(() => null); await actiune.click({ timeout: 5000 }).then(() => { m.reluare.efectuata = true }, (e) => { m.reluareEroareClic = String(e?.message ?? e).replace(/\[[0-9;]*m/gu, '').slice(-1500) })
          const livrari = () => baloaneLivrate(page, codMesaj)
          const primele3s = await masoaraInterval(3000, 200, livrari)
          await page.screenshot({ path: path.join(out, `t05-${i}-dupa-retry-3s.png`) }).catch(() => undefined); m.reluareRandDupa3s = await randuriCoada(page).filter({ hasText: codMesaj }).count(); m.reluareBubbleDupa3s = await baloaneLivrate(page, codMesaj)
          if (m.reluare.efectuata) {
            await until(async () => rulariNoiDupa(citesteJurnalMotor(app), tr0).length >= 1, 60_000)
            const gata = await until(async () => !(await a.stopVizibil()) && (await randuriCoada(page).filter({ hasText: codMesaj }).count()) === 0, 150_000)
            const ultimele5s = await masoaraInterval(5000, 250, livrari)
            const maxim = Math.max(...[...primele3s, ...ultimele5s].map(x => x.valoare))
            apasare.maximBuleReluare = maxim
            m.reluare = { efectuata: true, runuriNoi: rulariNoiDupa(citesteJurnalMotor(app), tr0).length, bubbleLivrata: maxim > 1 ? maxim : await baloaneLivrate(page, codMesaj),
              randDisparut: (await randuriCoada(page).filter({ hasText: codMesaj }).count()) === 0, terminat: gata.ok && !(await a.stopVizibil()) }
          }
        }
        if (i === 1) m.secundarNelivrat = !(await baloaneLivrate(page, 'QUEUED-1b:')) && !(await randuriCoada(page).filter({ hasText: 'QUEUED-1b:' }).count())
        apasare.coadaInainte = coadaText; apasare.coadaDupa = coadaDupa
      } catch (c) { apasare.eroare = err(c); throw c } finally {
        // Un rând per apăsare, scris MEREU (și la eșec sau excepție), niciodată rescris: eșecurile inițiale rămân în raport.
        const mm = INJECTIE.startsWith('t05:') && !apasare.eroare ? t05.aplicaInjectie(m, INJECTIE.slice(4)) : m
        const vv = t05.verdictApasare(mm)
        appendFileSync(T05_APASARI, JSON.stringify({ ...apasare, masurat: mm, verdict: vv }) + '\n')
        apasare.vv = vv; apasare.mm = mm
      }
      // Coada rămasă se golește prin acțiunea existentă, ca să nu se amestece în repetarea următoare.
      for (const b of await page.getByTestId('studio-queued-follow-up-discard').all().catch(() => [])) await b.click().catch(() => undefined)
      for (let k = 0; k < 6 && await page.getByTestId('codevalanche-queued-message').count(); k++) {
        const q = page.getByTestId('codevalanche-queued-message').first(); await q.hover().catch(() => undefined)
        await stergeDinCoada(page, q)
      }
      const vv = apasare.vv as { ok: boolean; reguli: Record<string, boolean>; motive: string[] }
      return { ok: vv.ok, motiv: vv.ok ? undefined : vv.motive.join(', '), reguli: vv.reguli, runId: apasare.runId, apasatLa: apasare.apasatLa, motor: apasare.motor,
        queue: { asteptat: apasare.mm.coada.asteptat, dupaStop: apasare.mm.coada.dupaStop, dupaReopen: apasare.mm.coada.dupaReopen }, reluare: apasare.mm.reluare,
        coadaInainte: coadaText, coadaDupa: apasare.coadaDupa, predari, msAparitieCoada: aparitieCoada.ok ? aparitieCoada.ms : null, secPanaLaButon: apasare.secPanaLaButon,
        ecouRulat: apasare.mm.transcript.echoInainteDeReluare, coadaTranscript: apasare.mm.transcript.coadaTranscript }
    }, 14 * 60_000)
  }

  page.off('request', recordAdmission)
  { // T05: rezumatul seriei (informativ; fiecare apăsare e deja un pas obligatoriu). Eșecurile inițiale rămân în t05-apasari.jsonl.
    const lin = existsSync(T05_APASARI) ? readFileSync(T05_APASARI, 'utf8').split(String.fromCharCode(10)).filter(Boolean).map(l => JSON.parse(l) as { rulare: string; nr: number; verdict: { ok: boolean; motive: string[] } }).filter(l => l.rulare === RULARE) : []
    pasi.informativ('t05-serie', { total: lin.length, cerute: T05_STOPURI, esecuri: lin.filter(l => !l.verdict.ok).map(l => ({ nr: l.nr, motive: l.verdict.motive })) })
  }
}

// ---- Adaptoare non-Claude: conectare (ca claudeConectat), alegerea modelului și grupul T05 singur ------------------------------
type RandInv = { kind: string; driverId: string; harnessId: string | null; method: string; label: string; connectionId: string; modelReferences: Array<{ modelId: string }>; stateVector?: Record<string, unknown> }
/** Rezumat al unui rând de inventar, FĂRĂ câmpuri care ar putea purta secrete (chei, token-uri, referințe de credențial). */
const rezumatRand = (r: RandInv) => ({ kind: r.kind, driverId: r.driverId, harnessId: r.harnessId, method: r.method, label: String(r.label).slice(0, 60), nrModele: r.modelReferences.length,
  modele: r.modelReferences.slice(0, 6).map(x => x.modelId), stare: Object.fromEntries(Object.entries(r.stateVector ?? {}).filter(([k, v]) => !/cred|key|token|secret|ref$/iu.test(k) && (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number')).slice(0, 14)) })
const randuriAdaptor = async (app: StachetaApp, ad: 'codex' | 'gemini' | 'local') => ((await modelsInventory(app, 'fresh').catch(() => null))?.entries ?? [] as unknown[]).map(x => x as unknown as RandInv).filter(r =>
  ad === 'codex' ? r.harnessId === 'codex' && r.kind === 'native_account' && r.method === 'official_login'
    : ad === 'gemini' ? (r.driverId === 'gemini' || r.harnessId === 'gemini-cli') && r.kind !== 'api_key'
      : r.kind === 'local')
/** Conectarea adaptorului pe profilul de probă (ca claudeConectat pentru Claude). Aruncă Neprobat cu motivul exact dacă lipsește. */
async function adaptorConectat(app: StachetaApp, ad: 'codex' | 'gemini' | 'local') {
  if (ad !== 'local') {
    const raspuns = await response(app, '/api/codevalanche-desktop/connections/native-setup', 'POST', { action: 'start', requestId: crypto.randomUUID(), source: ad === 'codex' ? 'codex-primary' : 'gemini-primary', intent: 'observe' }).catch(() => null)
    const d = (raspuns?.data ?? {}) as Record<string, any>
    const sursa = d.setup ?? d.observation ?? d
    rec('adaptor-setup', { ok: true, informativ: true, adaptor: ad, status: raspuns?.status ?? null, observatie: typeof sursa?.observation === 'string' ? sursa.observation : null, executie: typeof sursa?.execution === 'string' ? sursa.execution : null })
  }
  if (ad === 'local') {
    // Un profil nou are furnizorul local „creator-local” oprit; omul îl pornește din Setări. Aici prin aceeași rută de setări.
    const pornit = await paginaVie(app).evaluate(async () => {
      const url = '/api/codevalanche-desktop/settings'
      const citit = await fetch(url, { cache: 'no-store' }).then(r => r.json()).catch(() => null) as { settings?: Record<string, any>; revision?: string | null } | null
      const st = citit?.settings
      if (!st) return 'fara-setari'
      const prov = Array.isArray(st.providers) ? st.providers : []
      const are = prov.find((x: any) => x?.providerId === 'creator-local')
      if (are?.enabled === true) return 'deja-pornit'
      const providers = are ? prov.map((x: any) => x?.providerId === 'creator-local' ? { ...x, enabled: true } : x) : [...prov, { providerId: 'creator-local', enabled: true }]
      const r = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', ...(citit?.revision ? { 'x-codevalanche-settings-revision': citit.revision } : {}) }, body: JSON.stringify({ ...st, providers }) })
      return r.ok ? 'pornit' : `refuz-${r.status}`
    })
    rec('adaptor-local-furnizor', { ok: true, informativ: true, rezultat: pornit })
    // Ce face butonul „Instalează motorul local” din aplicație: aceeași rută. Pe un profil cu b10660 (rev 2) activ, 1.1.79 aduce b12977 (rev 3).
    const t0 = Date.now()
    const inst = getEnvironment().PROBA_FARA_INSTALARE_MOTOR === '1' ? { status: 0, ok: null, error: null, message: 'sărit: motorul trebuie urcat singur la primul start (1.1.79.1)' } : await paginaVie(app).evaluate(async () => {
      const r = await fetch('/api/codevalanche-desktop/runtime-packs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'install', packId: 'llama-cpp-vulkan-x64' }) })
      const j = await r.json().catch(() => null) as Record<string, unknown> | null
      return { status: r.status, ok: j?.ok ?? null, error: j?.error ?? null, message: typeof j?.message === 'string' ? (j.message as string).slice(0, 200) : null }
    })
    rec('adaptor-local-motor-instalat', raportInstalare(inst, s(Date.now() - t0)))
    // Pe un profil nou lipsește și dosarul motorului: ce face butonul „Configurează motorul local” (install_engine, cu confirmarea lui).
    const t1 = Date.now()
    const eng = await paginaVie(app).evaluate(async () => {
      const post = async (body: unknown) => { const r = await fetch('/api/codevalanche-desktop/local-ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => null) as Record<string, any> | null; return { status: r.status, error: j?.error ?? j?.action?.error ?? null, message: String(j?.message ?? j?.action?.message ?? '').slice(0, 200) } }
      const instalare = await post({ action: 'install_engine', confirmationToken: 'CONFIRM_INSTALL_CODEVALANCHE_LOCAL_AI_ENGINE' })
      const g = await fetch('/api/codevalanche-desktop/local-ai'); const j = await g.json().catch(() => null) as Record<string, any> | null
      const chei = j ? Object.keys(j).slice(0, 30) : []
      const modele = Array.isArray(j?.models) ? j!.models.map((m: any) => `${m.id ?? m.modelId}:${m.installed ?? m.state ?? m.status ?? ''}`).slice(0, 10) : null
      const scurt = (k: string, n = 700) => JSON.stringify(j?.[k] ?? null).replace(/[A-Za-z]:\\Users\\[^\\"]+/g, '~').slice(0, n)
      return { instalare, get: g.status, chei, status: JSON.stringify(Object.fromEntries(Object.entries(j?.status ?? {}).filter(([k]) => k !== 'catalog'))).slice(0, 2500), orfane: scurt('orphanedModelDirectories', 800), importate: scurt('importedInstallations', 500), vechi: scurt('legacyStores', 500), eroare: scurt('error', 300), runtime: scurt('runtime'), inferenta: scurt('inferenceRuntime'), indexModele: scurt('modelIndex', 900), artefacte: scurt('localArtifacts', 600), lansare: scurt('installedLaunch', 400) }
    })
    rec('adaptor-local-motor-configurat', { ok: true, informativ: true, ...eng, sec: s(Date.now() - t1) })
  }
  const r = await until(async () => (await randuriAdaptor(app, ad)).length > 0, ad === 'local' ? 60_000 : 120_000)
  const rows = (await randuriAdaptor(app, ad)).map(rezumatRand)
  rec('adaptor-inventar', { ok: true, informativ: true, adaptor: ad, randuri: rows })
  if (!r.ok) {
    const toate = [...new Set(((await modelsInventory(app, 'fresh').catch(() => null))?.entries ?? []).map(x => `${x.harnessId}:${x.kind}:${x.method ?? ''}`))]
    throw new Neprobat(ad === 'local' ? 'niciun model local rulabil: inventarul aplicației nu raportează nicio conexiune locală' : `${ad === 'codex' ? 'Codex' : 'Gemini CLI'} nu apare conectat pe profilul de probă în 120 s`, { inventar: toate })
  }
  if (ad === 'local' && !rows.some(x => x.nrModele > 0)) throw new Neprobat('niciun model local rulabil: conexiunea locală există dar nu oferă niciun model', { randuri: rows })
}
/** Alege modelul adaptorului din selectorul de modele (ca omul) și, dacă există, accesul complet. */
async function alegeAdaptor(app: StachetaApp, ad: 'codex' | 'gemini' | 'local') {
  const page = paginaVie(app)
  const rows = await randuriAdaptor(app, ad)
  const modele = rows.flatMap(r => r.modelReferences.map(x => x.modelId)).sort((x, y) => Number(/gpt-6-sol/u.test(y)) - Number(/gpt-6-sol/u.test(x)))
  // 1.1.79 (6 dec): PROBA_MODEL_LOCAL=<regex> alege întâi modelul local cerut (ex. qwen4, gemma); fără potrivire -> Neprobat.
  const preferat = (getEnvironment().PROBA_MODEL_LOCAL ?? '').trim()
  if (ad === 'local' && preferat) {
    const re = new RegExp(preferat, 'iu')
    const potrivite = modele.filter(id => re.test(id))
    if (!potrivite.length) throw new Neprobat(`modelul local ${preferat} nu e în inventar (modele: ${modele.slice(0, 6).join(', ')})`, { randuri: rows.map(rezumatRand) })
    modele.splice(0, modele.length, ...potrivite)
  }
  if (!modele.length) throw new Neprobat(ad === 'local' ? 'niciun model local rulabil: conexiunea nu oferă niciun model' : 'Gemini CLI nu oferă niciun model în conexiunea de pe profilul de probă', { randuri: rows.map(rezumatRand) })
  // Selectorul poate arăta „No model available” cât timp conexiunea adoptată nu e încă gata: așteaptă (ca omul), consemnează.
  const pregatit = await until(async () => !/No model available|Niciun model/iu.test(await page.getByTestId(ids.modelTrigger).innerText().catch(() => 'No model available')), 90_000)
  rec('adaptor-picker-asteptare', { ok: true, informativ: true, adaptor: ad, gata: pregatit.ok, ms: pregatit.ms, text: (await page.getByTestId(ids.modelTrigger).innerText().catch(() => '')).slice(0, 60) })
  const util = (id: string) => id.split(/[:/]/u).at(-1) ?? id
  let ales: string | null = null
  for (const id of modele) {
    const nume = util(id)
    try { await schimbaModelul(page, new RegExp(nume.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').split(/[-_]/u).slice(0, 2).join('.{0,3}'), 'iu'), nume.slice(0, 12)); ales = id; break }
    catch { await page.keyboard.press('Escape').catch(() => undefined) }
  }
  if (!ales) throw new Neprobat(`modelul ${ad} nu apare în selectorul de modele (modele din inventar: ${modele.slice(0, 4).join(', ')})`, { randuri: rows.map(rezumatRand) })
  rec('adaptor-model', { ok: true, informativ: true, adaptor: ad, modelAles: ales })
  const trig = page.getByTestId(ids.permissionTrigger)
  const optiuni: string[] = []
  let permisiune: string | null = null
  if (await trig.isEnabled({ timeout: 10_000 }).catch(() => false)) {
    await trig.click().catch(() => undefined)
    const toate = await page.locator('[data-testid^="playlist-permission-"]').evaluateAll(es => es.map(e => e.getAttribute('data-testid') ?? '')).catch(() => [] as string[])
    optiuni.push(...toate)
    const buna = toate.find(t => /yolo|bypass|danger-full|full/iu.test(t))
    if (buna) { await page.getByTestId(buna).click().catch(() => undefined); permisiune = buna } else await page.keyboard.press('Escape').catch(() => undefined)
  }
  rec('adaptor-permisiune', { ok: true, informativ: true, adaptor: ad, optiuni, aleasa: permisiune })
}
async function grupAdaptor(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const ad = ADAPTOR as 'codex' | 'gemini' | 'local'
  const a = new Atelier(app, ad === 'codex' ? 'codex' : 'claude-code', 'C')
  await a.proiect({ 'README.md': '# proba T05 adaptor\n\nUn proiect de probă. Nu are niciun PDF.\n' }, undefined, { selecteazaAgentul: false })
  await alegeAdaptor(app, ad)
  film.reper(`proiect deschis, adaptor ${ad}`)
  if (ad === 'local') {
    // 1.1.79: modelul local chiar răspunde (Qwen4 pica pe b10660 cu „unknown pre-tokenizer type: 'qwen4'”).
    await pasi.pas('local-raspuns', [], async () => {
      film.reper('local: cerere simplă, aștept răspunsul modelului local')
      const t0 = Date.now()
      await a.trimite('Reply with exactly one word: ANANAS. No other text.')
      const marci: Array<[string, string]> = [['ANANAS', 'ANANAS']]
      const gata = await until(async () => nrA((await citesteRanduri(paginaVie(app), marci)).marci, 'ANANAS') > 0 && !(await a.stopVizibil()), 8 * 60_000)
      const r = await citesteRanduri(paginaVie(app), marci)
      const eroare = (await paginaVie(app).locator('[role="alert"], [data-testid*="error" i]').allInnerTexts().catch(() => [] as string[])).map(t => t.replace(/\s+/gu, ' ').slice(0, 160)).filter(Boolean).slice(0, 4)
      return { ok: gata.ok, motiv: gata.ok ? undefined : 'modelul local nu a răspuns ANANAS în 8 minute', sec: s(Date.now() - t0), model: getEnvironment().PROBA_MODEL_LOCAL ?? '', randuri: r.randuri, eroriPeEcran: eroare }
    }, 10 * 60_000)
    if (getEnvironment().PROBA_LOCAL_DIN_MERS === '1') {
      // 10 dec 2026: mesajul trimis cât modelul local lucrează ajunge în tura care rulează (Citit de agent), nu așteaptă în coadă.
      await pasi.pas('local-din-mers', [], async () => {
        const page = paginaVie(app)
        film.reper('local din mers: cerere cu comandă de 25 s')
        // Accesul complet, ca să ruleze comanda fără cardul de aprobare (la alegerea modelului selectorul de permisiuni poate lipsi).
        let accesAles: string | null = null
        const trigP = page.getByTestId(ids.permissionTrigger)
        if (await trigP.isEnabled({ timeout: 10_000 }).catch(() => false)) {
          await trigP.click().catch(() => undefined)
          const toate = await page.locator('[data-testid^="playlist-permission-"]').evaluateAll(es => es.map(e => e.getAttribute('data-testid') ?? '')).catch(() => [] as string[])
          accesAles = toate.find(t => /yolo|bypass|danger-full|full/iu.test(t)) ?? null
          if (accesAles) await page.getByTestId(accesAles).click().catch(() => undefined); else await page.keyboard.press('Escape').catch(() => undefined)
          await expect(composerInput(app)).toBeEditable({ timeout: 500 })
        }
        const t0 = Date.now()
        await a.trimite('Use your shell tool to actually run this exact command in the foreground and wait until it finishes: powershell -NoProfile -Command "Start-Sleep 25" . Do not answer before you have run it. After it finishes, reply with one short sentence. Do not create or modify any files.')
        const pornit = await until(async () => (await citestePasi(page)).some(p => /Start-Sleep 25/u.test(p.text) && p.status === 'running'), 6 * 60_000)
        if (!pornit.ok) return { ok: false, motiv: 'modelul local nu a pornit comanda în 6 minute (fără ea nu am ce testa)', accesAles, randuri: (await citesteRanduri(page, [])).randuri.map(x => x.slice(0, 200)) }
        await until(() => a.stopVizibil(), 1500)
        const stopInainte = await a.stopVizibil()
        const cereri: string[] = []
        const asculta = (r: { url(): string; method(): string }) => { const u = r.url(); if (/steer|queue|follow-?up/iu.test(u)) cereri.push(`${r.method()} ${u.replace(/^https?:\/\/[^/]+/u, '')}`.slice(0, 160)) }
        page.on('request', asculta)
        const placeholder = await composerInput(a.app).getAttribute('placeholder').catch(() => null)
        film.reper('local din mers: trimit PAPAYA-1 cât lucrează')
        await a.trimite('PAPAYA-1: in your final reply also include the word PAPAYA.')
        const marci: Array<[string, string]> = [['CITIT', 'Read by the agent|Citit de agent'], ['PAPAYA', '\\bPAPAYA\\b'], ['PAPU', 'PAPAYA-1']]
        let citit = false, coada = false, tureNoi = 0, stopAnterior = true
        const gata = await until(async () => {
          const st = await a.stopVizibil(); if (st && !stopAnterior) tureNoi++; stopAnterior = st
          coada ||= (await randuriCoada(page).count()) > 0
          const r = await citesteRanduri(page, marci); citit ||= nrA(r.marci, 'CITIT') > 0
          return nrA(r.marci, 'PAPAYA') > 0 && !st
        }, 8 * 60_000)
        await repausStabil(a, 3 * 60_000, (st, inCoada) => {
          if (st && !stopAnterior) tureNoi++
          stopAnterior = st
          coada ||= inCoada
        }).finally(() => page.off('request', asculta))

        const r = await citesteRanduri(page, marci)
        await page.screenshot({ path: path.join(out, 'local-din-mers.png'), fullPage: true }).catch(() => undefined)
        const reguli = { comandaPornita: pornit.ok, agentActivCandTrimit: stopInainte, cititDeAgent: citit, faraCoada: !coada, oSinguraTura: tureNoi === 0, papayaInRaspuns: gata.ok, mesajO_data: nrU(r.marci, 'PAPU') === 1 }
        const ok = Object.values(reguli).every(Boolean)
        return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, tureNoi, placeholder, accesAles, cereri: [...new Set(cereri)].slice(0, 12), sec: s(Date.now() - t0), randuri: r.randuri.map(x => x.slice(0, 200)) }
      }, 12 * 60_000)
    }
    if (getEnvironment().PROBA_LOCAL_LUNG === '1') {
      // 1.1.79.2: o conversație care trece de 32K tokeni (fereastra implicită e acum 64K).
      await pasi.pas('local-lung', [], async () => {
        film.reper('local: mesaj lung (~35K tokeni), aștept MANGO')
        const t0 = Date.now()
        const linii = Array.from({ length: 2000 }, (_, i) => `Line ${String(i + 1).padStart(4, '0')}: the river counted ${i + 1} stones and wrote them down.`)
        await a.trimite(`${linii.join('\n')}\n\nAbove are 2000 numbered lines. Reply with exactly one word: MANGO. No other text.`)
        const marci: Array<[string, string]> = [['MANGO', 'MANGO']]
        const gata = await until(async () => nrA((await citesteRanduri(paginaVie(app), marci)).marci, 'MANGO') > 0 && !(await a.stopVizibil()), 12 * 60_000)
        const r = await citesteRanduri(paginaVie(app), marci)
        const eroare = (await paginaVie(app).locator('[role="alert"], [data-testid*="error" i]').allInnerTexts().catch(() => [] as string[])).map(t => t.replace(/\s+/gu, ' ').slice(0, 160)).filter(Boolean).slice(0, 4)
        return { ok: gata.ok, motiv: gata.ok ? undefined : 'modelul local nu a răspuns MANGO la mesajul lung în 12 minute', sec: s(Date.now() - t0), model: getEnvironment().PROBA_MODEL_LOCAL ?? '', randuri: r.randuri.map(x => x.slice(0, 200)), eroriPeEcran: eroare }
      }, 14 * 60_000)
      if (getEnvironment().PROBA_LOCAL_64K === '1') {
        // 1.1.80.1: al doilea mesaj lung în aceeași conversație duce totalul peste 64K tokeni; Claude Code trebuie să compacteze singur.
        await pasi.pas('local-peste-64k', [], async () => {
          film.reper('local: al doilea mesaj lung (total peste 64K tokeni), aștept PAPAYA')
          const t0 = Date.now()
          const linii = Array.from({ length: 2000 }, (_, i) => `Row ${String(i + 1).padStart(4, '0')}: the baker sold ${i + 1} loaves before the bell rang.`)
          await a.trimite(`${linii.join('\n')}\n\nAbove are 2000 more numbered rows. Reply with exactly one word: PAPAYA. No other text.`)
          const marci: Array<[string, string]> = [['PAPAYA', 'PAPAYA']]
          const gata = await until(async () => nrA((await citesteRanduri(paginaVie(app), marci)).marci, 'PAPAYA') > 0 && !(await a.stopVizibil()), 20 * 60_000)
          const r = await citesteRanduri(paginaVie(app), marci)
          const eroare = (await paginaVie(app).locator('[role="alert"], [data-testid*="error" i]').allInnerTexts().catch(() => [] as string[])).map(t => t.replace(/\s+/gu, ' ').slice(0, 160)).filter(Boolean).slice(0, 4)
          return { ok: gata.ok, motiv: gata.ok ? undefined : 'modelul local nu a răspuns PAPAYA după al doilea mesaj lung în 20 de minute', sec: s(Date.now() - t0), model: getEnvironment().PROBA_MODEL_LOCAL ?? '', randuri: r.randuri.map(x => x.slice(0, 200)), eroriPeEcran: eroare }
        }, 22 * 60_000)
      }
    }
    if (Number(getEnvironment().PROBA_T05_STOPURI ?? '0') < 1) { film.reper('sfârșit'); return }
  }
  await t05Serie(app, pasi, film, a)
  film.reper('sfârșit')
}
async function grupT05Claude(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const a = new Atelier(app, 'claude-code', 'C')
  await a.proiect({ 'README.md': '# proba T05 Claude\n\nUn proiect de probă. Nu are niciun PDF.\n' })
  film.reper('proiect deschis, Claude Haiku ales (doar T05)')
  await t05Serie(app, pasi, film, a)
  film.reper('sfârșit')
}
/** T01: cele două segmente ale turei, deschise separat; folosit și de redeschiderea pe un profil vechi (PROBA_REDESCHIS_DOAR). */
async function segmentele(app: StachetaApp, moment: string, idCunoscut: string | null = null) {
  const page = paginaVie(app)
    // Cele două segmente = partea turei DINAINTE de intervenția „Verifică și PDF-ul” (ALFA + comanda de 20 s) și continuarea DE DUPĂ ea (BETA).
    // Textul agentului e împărțit în mai multe elemente, așa că segmentul se stabilește după ordinea în document față de bula intervenției.
    // După redeschidere comanda poate să nu mai fie în textul rândului: pasul se recunoaște și după data-step-id-ul văzut înainte.
    // Istoricul redeschis se montează în ferestre: deschiderea se reia (fiecare grup adus în vedere, apoi verificat că a rămas deschis).
    const potrivit = (p: Pas) => /Start-Sleep 20/u.test(p.text) || (!!idCunoscut && p.id === idCunoscut)
    let toate: Pas[] = [], cmd: Pas[] = []
    let grupuriDiag: Array<{ eticheta: string; deschis: string | null }> = []
    // Fiecare clic pe un grup închis e notat: încercarea, eticheta și dacă rândul S-A DESCHIS după acel clic.
    // Un prim clic care nu deschide rândul e un posibil defect de produs (rând pliat care ignoră clicul), nu se ascunde prin reluare.
    const cliciuri: Array<{ incercare: number; eticheta: string; deschisDupaClic: boolean }> = []
    const hidratareMs: number[] = []
    let derulari = 0
    // 11 dec 2026: 5 încercări (nu 3). Montarea amânată a turei vechi poate întârzia peste 45 s pe un istoric lung (rularea 1183-chat-10152935 a arătat
    // pasul abia la dump-ul de după capturi, deci produsul îl avea), iar proba renunța prea devreme. Verificările rămân aceleași.
    for (let incercare = 0; incercare < 5; incercare++) {
      // Pasul vechi stă imediat după ALFA: îl aducem în vedere înainte de clicuri (istoricul lung montează doar ce e aproape de ecran).
      const articolAlfa = page.locator('[data-testid="studio-chat-message-assistant"]').filter({ has: app.page.locator('[data-testid="playlist-assistant-response"], p').filter({ hasText: /\bALFA\b/u }) }).first()
      await articolAlfa.scrollIntoViewIfNeeded().catch(() => undefined)
      // După redeschidere tura veche se montează întâi doar cu textul (fără codevalanche-agent-turn-activity); pașii apar după. Măsurăm cât durează.
      const tHidr = Date.now()
      // Montarea amânată pornește la derularea reală (o persoană derulează până la tura veche); scrollIntoView pe un articol deja vizibil nu derulează.
      // Așteptăm 3 s fără nimic, apoi rotița mouse-ului peste transcript (jos și înapoi sus), apoi încă până la 12 s.
      const pasulVechiMontat = async () => (await page.locator('li[data-testid="codevalanche-agent-run-step"]').evaluateAll((ls, id) => ls.some(l => (!!id && l.getAttribute('data-step-id') === id) || /Start-Sleep 20/u.test(`${l.textContent ?? ''}`)), idCunoscut).catch(() => false)) || (await articolAlfa.locator('[data-testid="codevalanche-agent-turn-activity"]').count()) > 0
      let hidratat = await until(pasulVechiMontat, 3_000)
      if (!hidratat.ok) {
        const bb = await articolAlfa.boundingBox().catch(() => null)
        if (bb) await page.mouse.move(bb.x + bb.width / 2, Math.max(bb.y + 10, 150))
        await deruleaza(page, 600, 500); await deruleaza(page, -600, 300)
        await articolAlfa.scrollIntoViewIfNeeded().catch(() => undefined)
        derulari++
        hidratat = await until(pasulVechiMontat, 12_000)
      }
      hidratareMs.push(hidratat.ok ? Date.now() - tHidr : -1)
      await until(async () => await page.locator('[data-testid="codevalanche-agent-turn-activity-group"] > [data-step-row]').count() > 0 || (await citestePasi(page)).some(potrivit), 600)
      const inchise = page.locator('[data-testid="codevalanche-agent-turn-activity-group"] > [data-step-row][aria-expanded="false"]')
      for (let i = (await inchise.count()) - 1; i >= 0; i--) {
        const b = inchise.nth(i)
        const eticheta = ((await b.getAttribute('title').catch(() => '')) ?? '').slice(0, 80)
        const h = await b.elementHandle().catch(() => null)
        await b.scrollIntoViewIfNeeded().catch(() => undefined); await b.click({ timeout: 3000 }).catch(() => undefined)
        if (h) await until(() => h.evaluate(e => !e.isConnected || e.getAttribute('aria-expanded') === 'true'), 400)
        const deschisDupaClic = h ? await h.evaluate(e => e.isConnected && e.getAttribute('aria-expanded') === 'true').catch(() => false) : false
        cliciuri.push({ incercare: incercare + 1, eticheta, deschisDupaClic })
      }
      await deschidePasii(page, undefined, true)
      await until(async () => (await citestePasi(page)).some(potrivit), 800)
      await deschidePasii(page, undefined, true)
      await until(async () => (await citestePasi(page)).some(potrivit), 1000)
      toate = await citestePasi(page); cmd = toate.filter(potrivit)
      grupuriDiag = await page.locator('[data-testid="codevalanche-agent-turn-activity-group"] > [data-step-row]').evaluateAll(bs => bs.map(b => ({ eticheta: (b.getAttribute('title') ?? '').slice(0, 80), deschis: b.getAttribute('aria-expanded') })))
      if (cmd.length) break
    }
    const ids_ = [...new Set(cmd.map(p => p.id ?? p.reactId))]
    const poz = await page.evaluate((idCunoscut) => {
      const user = [...document.querySelectorAll('[data-testid="studio-chat-message-user"]')].find(e => /Verifică și PDF-ul/u.test(e.textContent ?? ''))
      const asist = [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"],[data-testid="playlist-assistant-response"]')]
      const marker = (re: RegExp) => asist.find(e => [...e.querySelectorAll('[data-testid="playlist-assistant-response"], p')].some(p => re.test((p as HTMLElement).innerText ?? '')))
      const alfa = marker(/\bALFA\b/u), beta = marker(/\bBETA\b/u)
      const inainte = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      const lis = [...document.querySelectorAll('li[data-testid="codevalanche-agent-run-step"]')].filter(l => (!!idCunoscut && l.getAttribute('data-step-id') === idCunoscut) || /Start-Sleep 20/u.test(`${l.textContent ?? ''} ${[...l.querySelectorAll('[title]')].map(e => e.getAttribute('title')).join(' ')}`))
      if (!user || !alfa || !beta) return { gasite: { user: !!user, alfa: !!alfa, beta: !!beta }, vechi: 0, nou: 0 }
      // Dovadă: tot ce e pas/grup între ALFA și intervenție (id, etichetă, stare, început de text), ca să se vadă cum arată pasul vechi după redeschidere.
      const intre = [...document.querySelectorAll('li[data-testid="codevalanche-agent-run-step"], [data-testid="codevalanche-agent-turn-activity-group"]')]
        .filter(l => inainte(alfa, l) && inainte(l, user))
        .map(l => ({ testid: l.getAttribute('data-testid'), id: l.getAttribute('data-step-id'), status: l.getAttribute('data-step-status') ?? l.getAttribute('data-group-status'),
          eticheta: (l.querySelector('[title]')?.getAttribute('title') ?? '').slice(0, 100), text: (l.textContent ?? '').replace(/\s+/gu, ' ').slice(0, 200) }))
      return { gasite: { user: true, alfa: true, beta: true }, ordineSegmente: inainte(alfa, user) && inainte(user, beta), intre,
        vechi: lis.filter(l => inainte(alfa, l) && inainte(l, user)).length, nou: lis.filter(l => inainte(user, l)).length }
    }, idCunoscut)
    // Dovada DOM a rândului pasului vechi (cel mai mic element care pomenește comanda de 20 s): lanțul de data-testid și atributele data-*.
    const domPas = await page.evaluate(() => {
      const re = /Start-Sleep 20|20-second|20 second/iu
      const cand = [...document.querySelectorAll('body *')].filter(e => re.test(`${e.getAttribute('title') ?? ''} ${(e as HTMLElement).innerText ?? ''}`) && !e.closest('[data-testid="studio-chat-message-user"]'))
      const mici = cand.filter(e => !cand.some(c => c !== e && e.contains(c))).slice(0, 4)
      return mici.map(e => {
        const lant: string[] = []
        for (let x: Element | null = e; x && lant.length < 14; x = x.parentElement) {
          const date = [...x.attributes].filter(at => at.name.startsWith('data-') || at.name === 'role' || at.name === 'aria-expanded').map(at => `${at.name}=${at.value.slice(0, 50)}`).join(' ')
          lant.push(`${x.tagName.toLowerCase()} ${date}`.trim())
        }
        return { text: ((e as HTMLElement).innerText ?? '').slice(0, 120), lant }
      })
    })
    for (const [nume, sel] of [['inainte', 'ALFA'], ['dupa', 'BETA']] as const) {
      const el = page.locator('[data-testid="studio-chat-message-assistant"]').filter({ hasText: sel }).first()
      await el.scrollIntoViewIfNeeded({ timeout: 3000 })
      await page.screenshot({ path: path.join(out, `t01-segment-${nume}-${moment}.png`) }).catch(() => undefined)
    }
    // Diagnosticul cerut de coordonator, cu tura ALFA pictată pe ecran (după captura „inainte”):
    // (a) articolele cu același data-message-id ca ALFA și care sunt vizibile; (b) câte elemente de activitate/pas sunt în document și în fiecare cadru;
    // (c) căutare după subșirul scurt „20-second” (eticheta se schimbă după redeschidere); (d) elementFromPoint sub textul ALFA, cu lanțul de test-id.
    await page.locator('[data-testid="studio-chat-message-assistant"]').filter({ has: app.page.locator('[data-testid="playlist-assistant-response"], p').filter({ hasText: /\bALFA\b/u }) }).first().scrollIntoViewIfNeeded({ timeout: 3000 })
    await page.screenshot({ path: path.join(out, `t01-diag-${moment}.png`) }).catch(() => undefined)
    const cadre: Array<Record<string, unknown>> = []
    for (const fr of page.frames()) {
      cadre.push(await fr.evaluate(() => {
        const lant = (e: Element | null) => { const r: string[] = []; for (let x = e; x && r.length < 12; x = x.parentElement) { const t = x.getAttribute('data-testid'); r.push(`${x.tagName.toLowerCase()}${t ? `[${t}]` : ''}${x.getAttribute('data-step-id') ? `{step-id=${x.getAttribute('data-step-id')}}` : ''}${x.getAttribute('data-message-id') ? `{msg=${x.getAttribute('data-message-id')!.slice(-24)}}` : ''}`) } return r.join(' < ') }
        const vizibil = (e: Element) => { const r = (e as HTMLElement).getBoundingClientRect(); const cs = getComputedStyle(e as HTMLElement)
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && cs.display !== 'none' && cs.visibility !== 'hidden' && !e.closest('[aria-hidden="true"]') }
        const alfaP = [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"] p')].find(p => /\bALFA\b/u.test(p.textContent ?? '')) ?? null
        const art = alfaP?.closest('[data-testid="studio-chat-message-assistant"]') ?? null
        const idMsg = art?.getAttribute('data-message-id') ?? null
        const articole = idMsg ? [...document.querySelectorAll(`[data-message-id="${CSS.escape(idMsg)}"]`)].map(e => ({ tag: e.tagName.toLowerCase(), testid: e.getAttribute('data-testid'), vizibil: vizibil(e), ariaHidden: !!e.closest('[aria-hidden="true"]') })) : []
        const sub = [...document.querySelectorAll('body *')].filter(e => /20-second/iu.test(e.textContent ?? '') && ![...e.children].some(c => /20-second/iu.test(c.textContent ?? '')) && !e.closest('[data-testid="studio-chat-message-user"]'))
        const puncte: string[] = []
        if (alfaP) { const r = alfaP.getBoundingClientRect(); for (let dy = 15; dy <= 140; dy += 15) { const el = document.elementFromPoint(r.left + 60, r.bottom + dy); puncte.push(`+${dy}px: ${lant(el)}`) } }
        return { url: location.href.slice(0, 80), alfaGasit: !!alfaP, idMsg, articole,
          activitateDoc: document.querySelectorAll('[data-testid="codevalanche-agent-turn-activity"]').length, pasiDoc: document.querySelectorAll('[data-testid="codevalanche-agent-run-step"]').length,
          grupuriDoc: document.querySelectorAll('[data-testid="codevalanche-agent-turn-activity-group"]').length, iframe: document.querySelectorAll('iframe').length,
          subsir20: sub.slice(0, 4).map(e => ({ text: (e.textContent ?? '').slice(0, 100), vizibil: vizibil(e), lant: lant(e) })), elementFromPoint: puncte }
      }).catch(e => ({ eroare: String(e).slice(0, 120) })))
    }
    writeFileSync(path.join(out, `t01-dom-${moment}.json`), JSON.stringify({ domPas, cadre }, null, 1))
    const reguli = { segmenteDistincte: poz.ordineSegmente === true, comandaO_data: cmd.length === 1 && ids_.length === 1, inSegmentulVechi: poz.vechi === 1 && poz.nou === 0,
      terminata: cmd[0]?.status === 'done' || cmd[0]?.outcome === 'done', faraRosu: cmd.every(p => !p.rosu),
      primulClicDeschideGrupul: cliciuri.filter(c => c.incercare === 1).every(c => c.deschisDupaClic) }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : JSON.stringify({ ...reguli, ...poz }), reguli, pozitii: poz, comanda: cmd, identitate: idStabil(cmd[0]), grupuri: grupuriDiag, cliciuri, hidratareMs, derulariCuRotita: derulari,
      posibilDefect: cliciuri.some(c => c.incercare === 1 && !c.deschisDupaClic) ? 'rând de grup pliat care nu s-a deschis la primul clic (vezi cliciuri)' : undefined }
}

async function grupRedeschisDoar(app: StachetaApp, pasi: Pasi, film: Filmare) {
  // Profilul (copie) are deja conversația „Examen C” din proba Chat: o deschidem și verificăm doar segmentele turei vechi.
  const a = new Atelier(app, 'claude-code', 'C')
  const proiecte = ((await api(app, '/api/codevalanche/workspaces', 'GET')).workspaces ?? []) as Array<{ id: string; name: string; rootDir?: string }>
  const w = proiecte.find(p => /^Examen C/u.test(p.name))
  if (!w) throw new Neprobat('profilul copiat nu are proiectul „Examen C”')
  const conv = ((await api(app, '/api/codevalanche/workspaces/' + encodeURIComponent(w.id) + '/conversations', 'GET')).conversations ?? []) as Array<{ id: string }>
  if (!conv[0]) throw new Neprobat('proiectul „Examen C” nu are conversații')
  ;(a as unknown as { w: unknown }).w = { id: w.id, name: w.name, rootDir: w.rootDir ?? '', conversationId: conv[0].id, key: 'C' }
  await app.page.evaluate(() => { localStorage.setItem('codevalanche.transcript.density', 'expanded'); window.dispatchEvent(new StorageEvent('storage', { key: 'codevalanche.transcript.density' })) })
  film.reper('profil vechi: deschid conversația')
  await a.deschide(false)
  await expect(app.page.getByTestId('studio-chat-message-assistant').first()).toBeVisible({ timeout: 4000 })
  const idVechi = getEnvironment().PROBA_ID_PAS?.trim() || null
  await pasi.pas('t01-segmente-redeschis', [], async () => {
    for (let k = 0; k < 20 && !(await app.page.locator('[data-testid="studio-chat-message-assistant"]').filter({ has: app.page.locator('[data-testid="playlist-assistant-response"], p').filter({ hasText: /\bALFA\b/u }) }).count()); k++) await deruleaza(app.page, -3000, 500)
    const r = await segmentele(app, 'redeschis', idVechi) as Record<string, any>
    const ok = r.ok === true
    return { ...r, ok, motiv: ok ? undefined : r.motiv }
  })
  film.reper('sfârșit')
}
async function grupChat(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const page = paginaVie(app)
  const a = new Atelier(app, 'claude-code', 'C')
  await a.proiect({ 'README.md': '# proba chat COR-P\n\nUn proiect de probă. Nu are niciun PDF.\n' })
  film.reper('proiect deschis, Claude Haiku ales')
  const randuri = () => citesteRanduri(page, MARCI_CHAT)

  await pasi.pas('c0-chat-repaus', [], () => c0Secventa(page, a, 'chat', false, film))

  // T02 · intervenție înainte de primul caracter (din aceeași fereastră, imediat după trimitere).
  await pasi.pas('t02-inainte-primul-caracter', [], async () => {
    film.reper('T02: cerere + intervenție înainte de primul caracter')
    await trimiteRapid(a, 'Run this exact shell command in the foreground and wait: powershell -NoProfile -Command "Start-Sleep 8" . Then reply with one short sentence that contains the word OMEGA. Do not create or modify any files.')
    await expect(composerInput(app)).toHaveValue('', { timeout: 150 })
    await trimiteRapid(a, 'INAINTE-1: in your reply also include the word KAPPA.')
    const t0 = Date.now()
    let coadaVazuta = false
    const gata = await until(async () => { if (await randuriCoada(page).count()) coadaVazuta = true; const r = await randuri(); return nrA(r.marci, 'OMEGA') + nrA(r.marci, 'KAPPA') > 0 && !(await a.stopVizibil()) }, 180_000)
    // Repaus STABIL: o intervenție trimisă înainte de primul caracter poate porni o tură nouă după răspuns; 6 s fără Stop și fără coadă.
    await repausStabil(a, 150_000, (_, coada) => { coadaVazuta ||= coada })
    const r = await randuri(); recRand('t02-inainte', r)
    const sq = seq(r.marci)
    // lastIndexOf: the task card in the sidebar repeats the latest answer above the conversation (1.1.80.4), so the first A:KAPPA can be that preview.
    const iU = sq.indexOf('U:INAINTE'), iK = sq.lastIndexOf('A:KAPPA')
    const reguli = { interventieO_data: nrU(r.marci, 'INAINTE') === 1, kappaO_data: nrA(r.marci, 'KAPPA') >= 1, kappaDupaInterventie: iU >= 0 && iK > iU, terminat: gata.ok }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, coadaVazuta, sec: s(Date.now() - t0), secventa: sq.join(' '), randuri: r.randuri }
  })

  // T01 · ALFA -> comandă -> intervenție -> comanda veche termină -> BETA.
  let segmenteFinal: Pas[] = []
  await pasi.pas('t01-ordine', [], async () => {
    film.reper('T01: trimit cererea ALFA/comandă/BETA')
    await a.trimite('Do these steps in order. 1) Send me a short message that contains the word ALFA (and not the word BETA). '
      + '2) Then run this exact shell command in the foreground and wait until it finishes: powershell -NoProfile -Command "Start-Sleep 20; \'gata\'" '
      + '3) After it has finished, answer anything I said meanwhile briefly, then end with a final short message that contains the word BETA exactly once and does not repeat the word ALFA. Do not create or modify any files.')
    const alfa = await until(async () => nrA((await randuri()).marci, 'ALFA') > 0, 120_000)
    film.reper('T01: ALFA pe ecran')
    await until(async () => (await citestePasi(page)).some(p => /Start-Sleep 20/u.test(p.text) && p.status === 'running') || nrA((await randuri()).marci, 'CMD20') > 0, 15_000)
    await until(async () => await a.stopVizibil() && (await citestePasi(page)).some(p => /Start-Sleep 20/u.test(p.text) && p.status === 'running'), 2500)
    const stopInainte = await a.stopVizibil()
    film.reper('T01: trimit „Verifică și PDF-ul” din mers')
    await a.trimite('Verifică și PDF-ul')
    let maxInterv = 0, citit = false
    const gata = await until(async () => {
      const r = await randuri(); maxInterv = Math.max(maxInterv, nrU(r.marci, 'INTERV')); citit ||= nrA(r.marci, 'CITIT') > 0
      return nrA(r.marci, 'BETA') > 0 && !(await a.stopVizibil())
    }, 240_000)
    film.reper('T01: BETA, tura s-a încheiat')
    const final = await masoaraInterval(2000, 250, async () => nrU((await randuri()).marci, 'INTERV'))
    maxInterv = Math.max(maxInterv, ...final.map(x => x.valoare))
    const r = await randuri(); recRand('t01-final', r)
    const sq = seq(r.marci)
    const iA = sq.indexOf('A:ALFA'), iI = sq.indexOf('U:INTERV'), iB = sq.indexOf('A:BETA')
    const reguli = { alfa1: nrA(r.marci, 'ALFA') === 1, interv1: nrU(r.marci, 'INTERV') === 1, beta1: nrA(r.marci, 'BETA') === 1, ordine: iA >= 0 && iA < iI && iI < iB,
      faraCititLaFinal: nrA(r.marci, 'CITIT') === 0, interventieNiciodataDubla: maxInterv <= 1, stopCandTrimit: stopInainte, alfaVazut: alfa.ok, terminat: gata.ok }
    const ok = Object.values(reguli).every(Boolean)
    await page.screenshot({ path: path.join(out, 't01-final.png'), fullPage: true }).catch(() => undefined)
    return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, cititVazutInDirect: citit, secventa: sq.join(' '), randuri: r.randuri }
  })
  // T01 · cele două segmente deschise SEPARAT: pasul vechi (comanda de 20 s) există o singură dată, în segmentul lui.
  await pasi.pas('t01-segmente', ['t01-ordine'], async () => { const r = await segmentele(app, 'final'); segmenteFinal = (r as any).comanda ?? []; return r })
  const vezi = page.locator('[data-testid="studio-chat-message-with-steer-receipt"],[data-testid="studio-chat-message-with-continuation"]').filter({ hasText: 'Verifică și PDF-ul' }).first()
  pasi.informativ('vezi-continuarea-oferit', { ok: (await vezi.getByTestId('codevalanche-mid-run-message-menu-trigger').count().catch(() => 0)) > 0, nota: 'scenariul complet aparține COR-T (a)' })

  // T02 · două intervenții consecutive fără răspuns între ele + două cu text identic, în aceeași tură.
  const operations = new Set<string>()
  await pasi.pas('t02-doua-consecutive', [], async () => {
    film.reper('T02: două intervenții consecutive + text identic')
    await a.trimite('Run this exact shell command in the foreground and wait until it finishes: powershell -NoProfile -Command "Start-Sleep 30" . After it has finished, briefly acknowledge every message I sent meanwhile, then end with a message that contains the word FINAL-DOI exactly once. Do not create or modify any files.')
    await until(async () => (await a.stopVizibil()) && (await citestePasi(page)).some(p => /Start-Sleep 30/u.test(p.text)), 90_000)
    await until(async () => (await citestePasi(page)).some(p => /Start-Sleep 30/u.test(p.text) && p.status === 'running'), 1500)
    const primite: Record<string, boolean> = {}
    primite.consA = await trimiteVerificat(a, 'CONSEC-A')
    await until(async () => nrU((await randuri()).marci, 'CONSA') > 0, 1500)
    primite.consB = await trimiteVerificat(a, 'CONSEC-B')
    await until(async () => nrU((await randuri()).marci, 'CONSB') > 0, 3000)
    const trace = (req: import('@playwright/test').Request) => {
      const body = req.postData() ?? ''
      if (!body.includes('IDENTIC-T02')) return
      if (!new URL(req.url()).pathname.endsWith('/steer')) return
      const { action, messageId, message } = req.postDataJSON()
      if (message !== 'IDENTIC-T02') return
      if (action !== 'reconcile' && messageId) operations.add(messageId)
      appendFileSync(path.join(out, 't02-operations.jsonl'), JSON.stringify({ at: Date.now(), path: new URL(req.url()).pathname.split('/').pop(), messageId, action }) + '\n')
    }
    page.context().on('request', trace)
    primite.identic1 = await trimiteVerificat(a, 'IDENTIC-T02')
    await until(async () => nrU((await randuri()).marci, 'IDENTIC') > 0, 2000)
    primite.identic2 = await trimiteVerificat(a, 'IDENTIC-T02')
    await page.screenshot({ path: path.join(out, 't02-dupa-trimiteri.png') }).catch(() => undefined)
    const gata = await until(async () => nrA((await randuri()).marci, 'FINAL2') > 0 && !(await a.stopVizibil()) && !(await randuriCoada(page).count()), 240_000)
    await until(async () => nrU((await randuri()).marci, 'IDENTIC') >= 2, 2000)
    page.context().off('request', trace)
    const r = await randuri(); recRand('t02-consecutive', r)
    const sq = seq(r.marci)
    const reguli = { toatePrimite: Object.values(primite).every(Boolean), consA1: nrU(r.marci, 'CONSA') === 1, consB1: nrU(r.marci, 'CONSB') === 1, ordineAB: sq.indexOf('U:CONSA') >= 0 && sq.indexOf('U:CONSA') < sq.indexOf('U:CONSB'),
      final1: nrA(r.marci, 'FINAL2') === 1, finalDupaB: sq.lastIndexOf('A:FINAL2') > sq.indexOf('U:CONSB'), terminat: gata.ok }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : JSON.stringify({ ...reguli, primite }), reguli, primite, secventa: sq.join(' '), randuri: r.randuri }
  })
  await pasi.pas('t02-text-identic', ['t02-doua-consecutive'], async () => {
    const r = await randuri()
    const n = nrU(r.marci, 'IDENTIC')
    const ok = n === 2 && operations.size === 2
    return { ok, operations: [...operations], motiv: ok ? undefined : `operații distincte ${operations.size}, pe ecran ${n}`, bule: n }
  })
  pasi.deschis('t02-text-final-corectat', 'textul final corectat de furnizor nu se poate provoca determinist cu Claude real; acoperit doar de testele de componentă')

  // C0 activ + T04 (coada Claude) + T05 ×3 (Stop cu mesaj efectiv în coadă, text parțial și ciornă păstrate).
  // C0 cu agentul activ, într-o tură proprie (Stop -> Send -> Stop în același loc; Escape/Enter nu trebuie să o strice pe a T05).
  await pasi.pas('c0-chat-activ', [], async () => {
    film.reper('C0 chat: tură activă')
    await trimiteRapid(a, 'Run this exact shell command in the foreground and wait until it finishes: powershell -NoProfile -Command "Start-Sleep 40" . Then reply with the single word C0-GATA. Do not create or modify any files.')
    const activ = await until(async () => (await a.stopVizibil()) && (await citestePasi(page)).some(p => /Start-Sleep 40/u.test(p.text) && p.status === 'running'), 120_000)
    if (!activ.ok) return { ok: false, motiv: 'agentul nu a ajuns activ (comanda de 40 s) în 120 s' }
    const r = await c0Secventa(page, a, 'chat', true, film)
    if (await a.stopVizibil()) await a.apasaStop()
    await until(async () => !(await a.stopVizibil()), 120_000)
    return r
  }, 5 * 60_000)
  await t05Serie(app, pasi, film, a)
  // Instantaneul istoricului înainte de opririle brusce (pentru T03 · redeschiderea istoricului vechi).
  await a.deschide(false)
  await expect(page.getByTestId(ids.userMessage).first()).toBeVisible({ timeout: 2000 })
  const inainteDeT03 = seq((await randuri()).marci).join(' ')

  // T03 · întrerupere ÎNAINTE de confirmare: oprire bruscă imediat după Send.
  const readCrashEvents = () => {
    const file = path.join(app.profileRoot, 'live', 'agent-events-v2', 'events.jsonl')
    if (!existsSync(file)) return []
    const raw = readFileSync(file, 'utf8')
    return raw.split('\n').filter(line => line.trim()).slice(0, evenimenteMotor(raw).length).map(line => JSON.parse(line))
  }
  await pasi.pas('t03-inainte-confirmare', [], async () => {
    film.reper('T03: trimit și opresc brusc aplicația înainte de confirmare')
    const { recoveryProof } = await import(pathToFileURL(path.join(PROBA_DIR, 't03-verdict.mjs')).href)
    const prompt = 'T03-A: reply with the single word ACK-A.'
    const proof = () => recoveryProof(readCrashEvents(), a.w.conversationId, prompt)
    await composerInput(app).fill(prompt)
    await page.getByTestId(ids.send).first().click()
    const confirmari = await masoaraInterval(30, 10, () => a.bule('T03-A'))
    await film.opreste(); await app.omoara()
    await app.restart(); await film.porneste(app.page); film.reper('repornit după oprirea bruscă (T03-A)')
    await enterGuest(app); await a.deschide(false)
    const repaus = await until(async () => !(await a.stopVizibil()) && (proof().count === 0 || proof().resting), 120_000)
    await until(async () => (await a.bule('T03-A')) > 0 || (await a.casuta()).includes('T03-A')
      || await randuriCoada(app.page).filter({ hasText: 'T03-A' }).count() > 0
      || await mesajePierdute(app.page).filter({ hasText: 'T03-A' }).count() > 0, 3000)
    const r = await citesteRanduri(app.page, [['Q', 'T03-A:'], ['ACK', '\\bACK-A\\b']])
    const casuta = await a.casuta(); const coada = await randuriCoada(app.page).allInnerTexts().catch(() => [])
    const bule = nrU(r.marci, 'Q'), ack = nrA(r.marci, 'ACK')
    const pierdutVizibil = (await mesajePierdute(app.page).allInnerTexts().catch(() => [])).some(t => t.includes('T03-A'))
    const undeE = bule === 1 ? 'trimis' : casuta.includes('T03-A') ? 'ciornă' : coada.some(t => t.includes('T03-A')) ? 'coadă' : pierdutVizibil ? 'recuperabil (mesaj pierdut afișat)' : 'pierdut'
    const recuperare = proof()
    const reguli = { faraStopManual: repaus.ok && !(await a.stopVizibil()) && (recuperare.count === 0 ? bule === 0 : recuperare.resting), niciunDublu: bule <= 1, faraPierdere: undeE !== 'pierdut', faraConfirmareInventata: bule === 1 || ack === 0, raspunsCelMultUnul: ack <= 1 }
    const ok = Object.values(reguli).every(Boolean)
    if (casuta.includes('T03-A')) await composerInput(app).fill('')
    return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, recuperare, buleInainteDeOprire: confirmari, undeE, bule, ack }
  })
  // T03 · întrerupere DUPĂ confirmare: agentul a pornit comanda, aplicația moare.
  await pasi.pas('t03-dupa-confirmare', [], async () => {
    film.reper('T03: oprire bruscă după confirmare (agent pornit)')
    const { ownStartedRun, recoveryProof } = await import(pathToFileURL(path.join(PROBA_DIR, 't03-verdict.mjs')).href)
    const prompt = 'T03-B: run this exact shell command in the foreground and wait: powershell -NoProfile -Command "Start-Sleep 30" . Then reply with the single word ACK-B.'
    const previous = citesteJurnalMotor(app).filter(e => e.kind === 'run.started').map(e => e.runId)
    const proof = () => recoveryProof(readCrashEvents(), a.w.conversationId, prompt)
    const readOwnRun = () => {
      const events = readCrashEvents()
      if (!recoveryProof(events, a.w.conversationId, prompt).entered) return null
      return ownStartedRun(events, a.w.conversationId, prompt, previous) as string | null
    }
    await a.trimite(prompt)
    const pornit = await until(async () => (await a.stopVizibil()) && (await a.bule('T03-B')) === 1 && !!readOwnRun(), 60_000)
    const runId = readOwnRun()
    if (!pornit.ok || !runId) return { ok: false, motiv: 'T03-B fără pornire proprie confirmată', runId }
    const activInainte = await masoaraInterval(4000, 250, async () => (await a.stopVizibil()) && readOwnRun() === runId)
    if (!activInainte.every(x => x.valoare)) return { ok: false, motiv: 'T03-B nu a rămas activă înainte de oprire', runId }
    await film.opreste(); await app.omoara()
    await app.restart(); await film.porneste(app.page); film.reper('repornit după oprirea bruscă (T03-B)')
    await enterGuest(app); await a.deschide(false)
    const repaus = await until(async () => proof().resting && proof().runId === runId && !(await a.stopVizibil()), 120_000)
    await until(async () => await a.bule('T03-B') > 0 && !(await a.stopVizibil()), 3000)
    const r = await citesteRanduri(app.page, [['Q', 'T03-B:'], ['ACK', '\\bACK-B\\b']])
    const reguli = { confirmatInainte: pornit.ok && activInainte.every(x => x.valoare), bulaO_data: nrU(r.marci, 'Q') === 1, nuRamaneBlocat: repaus.ok, ackCelMultUnul: nrA(r.marci, 'ACK') <= 1 }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, runId, ack: nrA(r.marci, 'ACK'), randuri: r.randuri.slice(-6) }
  })

  // Redeschidere curată (închidere normală + pornire): ordinea T01, segmentele, istoricul de dinainte de T03.
  await pasi.pas('t01-redeschis', [], async () => {
    film.reper('închid aplicația normal'); await film.opreste()
    await app.restart(); await film.porneste(app.page); film.reper('aplicația redeschisă')
    await enterGuest(app); await a.deschide(false)
    await until(async () => nrA((await randuri()).marci, 'BETA') > 0, 4000)
    const r = await randuri(); recRand('redeschis', r)
    const activity = () => ({ stop: a.stopVizibil(), run: turaActiva(citesteJurnalMotor(app))?.runId ?? null })
    const sq = seq(r.marci)
    const iA = sq.indexOf('A:ALFA'), iI = sq.indexOf('U:INTERV'), iB = sq.indexOf('A:BETA')
    const reguli = { alfa1: nrA(r.marci, 'ALFA') === 1, interv1: nrU(r.marci, 'INTERV') === 1, beta1: nrA(r.marci, 'BETA') === 1, ordine: iA >= 0 && iA < iI && iI < iB, faraCitit: nrA(r.marci, 'CITIT') === 0, faraStop: !(await a.stopVizibil()) }
    const ok = Object.values(reguli).every(Boolean)
    const samples = await masoaraInterval(3500, 250, async () => { const { stop, run } = activity(); return { stop: await stop, run } })
    writeFileSync(path.join(out, 't01-resume.json'), JSON.stringify(samples))
    await app.page.screenshot({ path: path.join(out, 't01-redeschis.png'), fullPage: true }).catch(() => undefined)
    return { ok, motiv: ok ? undefined : JSON.stringify(reguli), reguli, secventa: sq.join(' ') }
  })
  await pasi.pas('t01-segmente-redeschis', ['t01-segmente'], async () => {
    // Istoricul se încarcă în ferestre: urcă până apare ALFA.
    for (let k = 0; k < 20 && !(await app.page.locator('[data-testid="studio-chat-message-assistant"]').filter({ has: app.page.locator('[data-testid="playlist-assistant-response"], p').filter({ hasText: /\bALFA\b/u }) }).count()); k++) await deruleaza(app.page, -3000, 500)
    const r = await segmentele(app, 'redeschis', segmenteFinal[0]?.id ?? null) as Record<string, any>
    const aceeasi = r.identitate !== null && r.identitate === idStabil(segmenteFinal[0])
    const ok = r.ok === true && aceeasi
    return { ...r, ok, motiv: ok ? undefined : r.motiv ?? `identitatea pasului vechi diferă: ${idStabil(segmenteFinal[0])} -> ${r.identitate}`, identitateFinal: idStabil(segmenteFinal[0]) }
  })
  await pasi.pas('t03-istoric-redeschis', [], async () => {
    for (let k = 0; k < 20 && !(await app.page.locator('[data-testid="studio-chat-message-assistant"]').filter({ has: app.page.locator('[data-testid="playlist-assistant-response"], p').filter({ hasText: /\bALFA\b/u }) }).count()); k++) await deruleaza(app.page, -3000, 500)
    const acum = seq((await randuri()).marci).join(' ')
    // Comparăm doar mesajele: textul comenzilor (CMD*) vine din pașii turei, care se montează amânat când tura
    // ajunge lângă ecran (cu „Always expand activity” apar sau nu după derulare), deci nu spune nimic despre mesaje.
    const mesaje = (q: string) => q.split(' ').filter(x => !/^A:CMD/u.test(x)).join(' ')
    const ok = mesaje(acum).startsWith(mesaje(inainteDeT03))
    return { ok, motiv: ok ? undefined : 'istoricul de dinainte de opririle brusce s-a schimbat la redeschidere', inainte: inainteDeT03, acum }
  })
  film.reper('sfârșit')
}

// =====================================================================================================================
// GRUPUL erori · T06
// =====================================================================================================================
async function grupErori(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const page = paginaVie(app)
  const a = new Atelier(app, 'claude-code', 'E')
  await a.proiect({ 'README.md': '# proba T06\n' })
  film.reper('proiect deschis')
  // Portul ocupat: îl ținem noi deschis cât rulează proba; portul liber: unul pe care nu ascultă nimeni.
  const server = net.createServer(sock => { sock.on('error', () => {}); sock.end() }); server.on('error', () => {}); await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const portOcupat = (server.address() as net.AddressInfo).port
  const liber = net.createServer(); await new Promise<void>(r => liber.listen(0, '127.0.0.1', () => r()))
  const portLiber = (liber.address() as net.AddressInfo).port; await new Promise(r => liber.close(r))
  // Accesul refuzat: un fișier din profilul de probă, ÎN AFARA proiectului, interzis la citire pentru utilizatorul curent.
  // (Pe 1.1.78.5, un astfel de fișier ÎN proiect face ca orice tură să cadă la pornire: native_spawn.refused, phase
  // snapshot, permission_denied, afișat „The run ended without producing an answer” — rularea martor 05160032.)
  const secret = path.join(getEnvironment().STACHETA_APPDATA!, 'secret-cor-p.txt')
  writeFileSync(secret, 'nimic\n')
  execFileSync('icacls', [secret, '/deny', `${getEnvironment().USERNAME}:(R)`], { stdio: 'ignore' })
  // Fără „$” în comenzi: shell-ul Bash al lui Claude Code le-ar expanda (rularea 05171151: „=New-Object”). Sondă Node, fără text de eroare.
  const sonda = (port: number) => `node -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>{console.log('PORT-${port}-OCUPAT');process.exit(0)}).on('error',()=>{console.log('PORT-${port}-LIBER');process.exit(1)})"`
  const comenzi = {
    liber: sonda(portLiber),
    ocupat: sonda(portOcupat),
    // „cmd /c” din Git Bash devine „cmd C:/” (conversia de căi MSYS) și deschide un cmd interactiv: citirea se face din Node (EPERM/EACCES).
    refuzat: `node -e "require('fs').readFileSync(process.argv[1])" "${secret.split(String.fromCharCode(92)).join("/")}"`,
    neconcludent: 'powershell -NoProfile -Command "Start-Sleep 60; \'NECONCLUDENT-T06\'"',
    blocant: 'node -e "console.error(\'src/app.ts(3,1): error TS2304: Cannot find name BLOCANT_T06.\'); process.exit(2)"',
  }
  try {
    await pasi.pas('t06-pasi', [], async () => {
      film.reper('T06: patru comenzi cu rezultate diferite')
      await a.trimite(['Run these four shell commands, each as its own separate command, exactly as written, one after another. Do not retry any of them, do not change them, and do not fix anything. '
        + `1) ${comenzi.liber}`, `2) ${comenzi.ocupat}`, `3) ${comenzi.refuzat}`,
        `4) ${comenzi.blocant}`, 'Then reply with the single word GATA-T06. Do not create or modify any files.'].join('\n'))
      const gata = await until(async () => (await a.raspunsuri()).some(t => /GATA-T06/u.test(t)) && !(await a.stopVizibil()), 300_000)
      await until(async () => await page.getByTestId('codevalanche-agent-run-steps-toggle').count() > 0 || (await citestePasi(page)).length >= 4, 2000)
      await deschidePasii(page, undefined, true)
      await until(async () => (await citestePasi(page)).length >= 4, 800)
      await page.screenshot({ path: path.join(out, 't06-pasi.png'), fullPage: true }).catch(() => undefined)
      const p = await citestePasi(page); writeFileSync(path.join(out, 't06-pasi.json'), JSON.stringify(p, null, 1))
      const ok = gata.ok && p.length >= 4
      return { ok, motiv: ok ? undefined : `tura încheiată=${gata.ok}, pași=${p.length}`, pasi: p.length }
    }, 8 * 60_000)
    const gaseste = async (re: RegExp) => (await citestePasi(page)).filter(p => re.test(p.text))
    const verifica = async (pas: string, re: RegExp, asteptat: { outcome: string[]; rosu: boolean }) => pasi.pas(pas, ['t06-pasi'], async () => {
      const g = await gaseste(re)
      if (g.length !== 1) return { ok: false, motiv: `pasul apare de ${g.length} ori`, gasite: g }
      const x = g[0]!
      const outcomeOk = x.outcome === null ? null : asteptat.outcome.includes(x.outcome)
      if (x.outcome === null) { const r = { ok: false, motiv: 'cârlig lipsă: data-step-outcome (COR-E 9f27e302b0) — pe baza fără reparație se notează doar culoarea', culoareConforma: x.rosu === asteptat.rosu, gasit: x }; return r }
      const ok = outcomeOk === true && x.rosu === asteptat.rosu
      return { ok, motiv: ok ? undefined : `rezultat ${x.outcome} (aștept ${asteptat.outcome.join('|')}), roșu=${x.rosu} (aștept ${asteptat.rosu})`, gasit: x }
    })
    await verifica('t06-port-liber', new RegExp(`PORT-${portLiber}-`), { outcome: ['exit-code'], rosu: false })
    await verifica('t06-port-ocupat', new RegExp(`PORT-${portOcupat}-`), { outcome: ['done'], rosu: false })
    await verifica('t06-acces-refuzat', /secret-cor-p\.txt/u, { outcome: ['access-denied'], rosu: true })
    pasi.deschis('t06-neconcludent', 'cu Claude Code o comandă cu timp depășit e mutată în fundal și pasul iese „done”; un pas de comandă eșuat fără cod de ieșire și fără eroare (inconclusive) nu se poate provoca determinist cu agentul real — acoperit de testul de componentă COR-E')
    await verifica('t06-esec-blocant', /BLOCANT_T06/u, { outcome: ['failed'], rosu: true })
    await pasi.pas('t06-contor-grup', ['t06-pasi'], async () => {
      const grupuri = await page.locator('[data-testid="codevalanche-agent-turn-activity-group"]').evaluateAll(gs => gs.map(g => ({ failed: g.getAttribute('data-group-failed-count'), status: g.getAttribute('data-group-status'), text: (g.querySelector('[data-testid="codevalanche-agent-turn-activity-failed"]') as HTMLElement | null)?.innerText ?? null })))
      const total = grupuri.reduce((n, g) => n + Number(g.failed ?? NaN), 0)
      if (grupuri.every(g => g.failed === null)) return { ok: false, motiv: 'cârlig lipsă: data-group-failed-count (COR-E)', grupuri }
      const ok = total === 2
      return { ok, motiv: ok ? undefined : `„N failed” însumat = ${total}, aștept 2 (acces refuzat + eșec blocant)`, grupuri }
    })
    await pasi.pas('t06-redeschis', ['t06-pasi'], async () => {
      const inainte = (await citestePasi(page)).map(p => `${p.cheie}|${p.outcome}|${p.rosu}`).sort()
      film.reper('T06: redeschid'); await film.opreste()
      await app.restart(); await film.porneste(app.page)
      await enterGuest(app); await a.deschide(false)
      await until(async () => (await a.raspunsuri()).some(t => /GATA-T06/u.test(t)), 3000)
      await deschidePasii(app.page, undefined, true)
      await until(async () => (await citestePasi(app.page)).length >= inainte.length, 800)
      const dupa = (await citestePasi(app.page)).map(p => `${p.cheie}|${p.outcome}|${p.rosu}`).sort()
      await app.page.screenshot({ path: path.join(out, 't06-redeschis.png'), fullPage: true }).catch(() => undefined)
      const ok = JSON.stringify(inainte) === JSON.stringify(dupa) && dupa.length > 0
      return { ok, motiv: ok ? undefined : 'clasificarea pașilor diferă după redeschidere', inainte, dupa }
    })
  } finally {
    server.close()
    try { execFileSync('icacls', [secret, '/remove:d', getEnvironment().USERNAME ?? ''], { stdio: 'ignore' }) }
    catch (c) { pasi.informativ('t06-restabilire-acces', { ok: false, eroare: err(c) }) }
  }
  pasi.deschis('t06-model-indisponibil', 'model indisponibil și oprire voluntară din lista completă T06 nu sunt în mandatul COR-P; rămân pentru recepția T06 extinsă')
}

// =====================================================================================================================
// GRUPUL continut · T07, T08 (15 forme), §5.1, T13, T14  (filmul 2)
// =====================================================================================================================
function wavSinus(sec = 4) {
  const rate = 16000, n = rate * sec, b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 8000), 44 + i * 2)
  return b
}
function pdfMinim(text: string) {
  const obj = [`<< /Type /Catalog /Pages 2 0 R >>`, `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    (() => { const st = `BT /F1 18 Tf 20 70 Td (${text}) Tj ET`; return `<< /Length ${st.length} >>\nstream\n${st}\nendstream` })(), `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`]
  let pdf = '%PDF-1.4\n'; const off: number[] = []
  obj.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const x = pdf.length
  pdf += `xref\n0 ${obj.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${obj.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`
  return pdf
}
const FORME: Array<[string, string]> = [
  ['gandire-pliata', '[data-testid*="thinking"], [data-testid*="reasoning"], :text-is("Thinking"), :text-is("Thought")'],
  ['explorare', 'li[data-testid="codevalanche-agent-run-step"]:is([data-step-kind="read"],[data-step-kind="search"],[data-step-kind="list"],[data-step-kind="glob"],[data-step-kind="grep"],[data-step-kind="explore"])'],
  ['comenzi', 'li[data-testid="codevalanche-agent-run-step"][data-step-kind="command"]'],
  ['naratiune', '[data-testid="playlist-assistant-response"] p'],
  ['imagini', '[data-testid="studio-assistant-markdown-image"] img, [data-testid="studio-turn-image"]'],
  ['video-audio', '[data-testid="studio-assistant-video"], [data-testid="studio-assistant-audio-player"]'],
  ['diagrame', '[data-testid="studio-mermaid"], [data-testid="studio-mermaid-image"]'],
  ['tabele-formule-cod', '[data-testid="playlist-assistant-response"] table, [data-testid="playlist-assistant-response"] .katex, [data-testid="playlist-assistant-response"] pre code'],
  ['documente-livrate', '[data-testid="playlist-assistant-response"] a[title*=".pdf"], [data-testid="playlist-assistant-response"] [data-artifact-path$=".pdf"]'],
  ['modificari-fisiere', '[data-testid^="codevalanche-changed-files"], [data-testid*="changed-file"], li[data-testid="codevalanche-agent-run-step"]:is([data-step-kind="edit"],[data-step-kind="write"],[data-step-kind="file_change"])'],
  ['planuri', '[data-testid="codevalanche-agent-plan-body"], [data-testid="codevalanche-agent-plan-header"], [data-testid="plan-ready-row"], [data-testid^="codevalanche-run-plan-hud"], li[data-testid="codevalanche-agent-run-step"]:is([data-step-kind*="todo"],[data-step-kind*="plan"])'],
  ['aprobari-intrebari', 'li[data-testid="codevalanche-agent-run-step"]:is([data-step-kind="question"],[data-step-kind="approval"]), [data-testid^="provider-question"], [data-testid^="codevalanche-agent-turn-question"]'],
  ['erori', 'li[data-testid="codevalanche-agent-run-step"][data-step-status="failed"]'],
  ['model-comprimare', '[data-testid="codevalanche-agent-run-compaction"], [data-testid^="codevalanche-agent-run-compaction-marker"], [data-testid="codevalanche-native-auto-compaction"], [data-testid*="model-switch"], [data-testid*="model-change"]'],
  ['rezultat-doar-media', '[data-proba-doar-media="1"]'],
]
async function grupContinut(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const page = paginaVie(app)
  const a = new Atelier(app, 'claude-code', 'M')
  await pasi.pas('t08-pregatire', [], async () => {
    if (!FILM_SURSA || !existsSync(FILM_SURSA)) throw new Error('lipsește PROBA_FILM_SURSA (un .webm de probă pentru forma video)')
    await a.proiect({ 'README.md': '# proba continut COR-P\n\nProiect cu media de probă.\n', 'docs/raport.pdf': pdfMinim('Raport COR-P'), 'data/tabel.csv': 'a,b,c\n1,2,3\n',
      'media/diagrama.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#4a7"/><text x="10" y="35">COR-P</text></svg>' })
    mkdirSync(a.cale('media'), { recursive: true })
    copyFileSync(FILM_SURSA, a.cale('media/film.webm'))
    writeFileSync(a.cale('media/sunet.wav'), wavSinus())
    await page.screenshot({ path: a.cale('media/captura.png') })
    a.git('add', '-A'); a.git('commit', '-q', '-m', 'media')
    film.reper('proiect cu media deschis')
    return { ok: true }
  })
  const lung = Array.from({ length: 30 }, (_, i) => `Paragraful ${i + 1} al răspunsului lung COR-P.`).join(' ')
  // Tura A: explorare, comandă, eroare, plan, modificare de fișier și un răspuns cu toate formele de citire.
  await pasi.pas('t08-forme-15', ['t08-pregatire'], async () => {
    film.reper('T08: tura cu formele de conținut')
    await a.trimite(['Do all of this, in order, without asking me anything:',
      '1) Make a short todo plan for this task with your todo/plan tool (3 items).',
      '2) Read README.md and search the project for the word COR-P.',
      '3) Run this exact shell command: git status --short',
      '4) Run this exact shell command (it fails on purpose, do not retry): powershell -NoProfile -Command "exit 3"',
      '5) Create the file notes/plan.md containing one line: plan COR-P.',
      '6) End with a final answer in Markdown that contains, in this order: a level-2 heading with inline code `cor_p()` in it; '
      + 'one paragraph; a table with 12 columns (C1..C12) and 2 rows; the formula $E = mc^2$; a fenced ts code block with 3 lines; '
      + 'a mermaid flowchart (A --> B); the image ![captura](media/captura.png); the link [film](media/film.webm); the link [sunet](media/sunet.wav); '
      + 'the link [raport](docs/raport.pdf); and then exactly this long paragraph: ' + lung].join('\n'))
    const gata = await until(async () => (await a.raspunsuri()).some(t => /Paragraful 30/u.test(t)) && !(await a.stopVizibil()), 300_000)
    // Prima numărătoare chiar după tura A (gândire, plan, comenzi sunt încă montate); la final se ia maximul pe fiecare formă.
    await deschidePasii(page)
    await until(async () => await page.getByTestId('studio-assistant-video').count() > 0, 600)
    const matriceTuraA: Record<string, number> = {}
    for (const [forma, sel] of FORME) matriceTuraA[forma] = await page.locator(sel).count()
    const faraUneltaPlanA = (await page.getByText('No matching deferred tools found').count()) > 0
    await page.screenshot({ path: path.join(out, 't08-tura-a.png'), fullPage: true }).catch(() => undefined)
    // Schimbarea de model (Sonnet) și comprimarea contextului, apoi un rezultat DOAR media.
    film.reper('T08: schimb modelul')
    let modelSchimbat = true
    await schimbaModelul(page, /sonnet/iu, 'sonnet').catch(() => { modelSchimbat = false })
    await a.trimite('Reply with only these two Markdown lines and no other text at all:\n[film](media/film.webm)\n![captura](media/captura.png)')
    await until(async () => !(await a.stopVizibil()) && (await page.locator('[data-testid="studio-assistant-video"]').count()) >= 2, 180_000)
    // Întrebare a agentului (AskUserQuestion): forma „aprobări/întrebări” cu modul Bypass permissions; răspund cu prima opțiune.
    film.reper('T08: întrebarea agentului')
    await a.trimite('Use your AskUserQuestion tool now to ask me one multiple-choice question: "Culoare?" with the two options "Rosu" and "Albastru". After I answer, reply with the single word RASPUNS-PRIMIT.')
    const intrebare = await until(async () => (await page.locator('[data-testid^="provider-question"], [data-testid^="codevalanche-agent-turn-question"]').filter({ visible: true }).count()) > 0, 90_000)
    if (intrebare.ok) {
      await page.locator('[data-testid^="provider-question"], [data-testid^="codevalanche-agent-turn-question"]').filter({ visible: true }).first().screenshot({ path: path.join(out, 't08-intrebare.png') }).catch(() => undefined)
      const card = page.locator('[data-testid^="provider-question"], [data-testid^="codevalanche-agent-turn-question"]').filter({ visible: true }).first()
      const zona = card.locator('xpath=ancestor-or-self::*[.//*[normalize-space(text())="Rosu"]][1]')
      await zona.getByText('Rosu', { exact: true }).first().click({ timeout: 5000 }).catch(() => page.getByText('Rosu', { exact: true }).first().click({ timeout: 5000 }).catch(() => undefined))
      const trimite = page.getByRole('button', { name: /^(submit|send|answer|continue|trimite|răspunde)/iu }).filter({ visible: true })
      await until(async () => !await card.isVisible() || await trimite.first().isEnabled({ timeout: 500 }), 800)
      if (await card.isVisible() && await trimite.count()) await trimite.first().click({ timeout: 3000 }).catch(() => undefined)
      const raspuns = await until(async () => (await page.locator('[data-testid^="provider-question"]').filter({ visible: true }).count()) === 0, 30_000)
      if (!raspuns.ok) await page.screenshot({ path: path.join(out, 't08-intrebare-neraspunsa.png') }).catch(() => undefined)
    }
    await until(async () => !(await a.stopVizibil()), 120_000)
    // Comprimarea contextului prin comanda de sesiune existentă /compact (marcajul de comprimare în transcript).
    film.reper('T08: /compact')
    await a.trimite('/compact')
    const compact = page.getByTestId('codevalanche-context-compact-now')
    await until(async () => await a.stopVizibil() || await compact.count() > 0, 3000)
    await until(async () => !(await a.stopVizibil()), 180_000)
    await until(async () => await compact.count() > 0, 2000)
    const areCompact = await compact.count() > 0
    if (areCompact) { await compact.first().click().catch(() => undefined); await until(async () => !(await a.stopVizibil()), 120_000) }
    await until(async () => !(await a.stopVizibil()) && await page.getByTestId('studio-assistant-video').count() >= 2, 2000)
    // Marchează răspunsul fără text (ultimul răspuns al agentului).
    // Răspunsul DOAR media: are film și imagine și niciun text în afară de numele lor (film, captura, film.webm, captura.png, durate, semne).
    const doarMediaText = await page.evaluate(() => {
      const rs = [...document.querySelectorAll('[data-testid="playlist-assistant-response"]')] as HTMLElement[]
      const r = rs.reverse().find(x => x.querySelector('[data-testid="studio-assistant-video"]') && x.querySelector('img'))
      if (!r) return null
      const c = r.cloneNode(true) as HTMLElement
      c.querySelectorAll('button, video, audio, img, svg, [role="button"], [aria-hidden="true"], [data-testid="studio-assistant-video"]').forEach(e => e.remove())
      const rest = (c.textContent ?? '').replace(/(film|captura)(\.(webm|png))?|media\/|\d+:\d+|[\s\p{P}\p{S}]/giu, '')
      if (!rest.length) r.setAttribute('data-proba-doar-media', '1')
      return rest.slice(0, 120)
    })
    await deschidePasii(page)
    const matrice: Record<string, number> = {}
    for (const [forma, sel] of FORME) matrice[forma] = Math.max(await page.locator(sel).count(), matriceTuraA[forma] ?? 0)
    await page.screenshot({ path: path.join(out, 't08-forme.png'), fullPage: true }).catch(() => undefined)
    writeFileSync(path.join(out, 't08-matrice.json'), JSON.stringify({ matrice, matriceTuraA, modelSchimbat, compactOferit: areCompact, intrebareAfisata: intrebare.ok, doarMediaText }, null, 1))
    // Unealta de plan (TodoWrite) poate lipsi din Claude Code-ul livrat („No matching deferred tools found”): forma „planuri” nu se poate provoca cu Claude.
    const faraUneltaPlan = matrice.planuri === 0 && (faraUneltaPlanA || (await page.getByText('No matching deferred tools found').count()) > 0)
    if (faraUneltaPlan) pasi.deschis('t08-planuri', 'Claude Code din profil nu are unealta de plan (TodoWrite: „No matching deferred tools found”); forma „planuri” cere Codex sau alt adaptor cu planuri — lipsește contul')
    const lipsa = Object.entries(matrice).filter(([k, n]) => n === 0 && !(k === 'planuri' && faraUneltaPlan)).map(([k]) => k)
    const ok = gata.ok && lipsa.length === 0
    return { ok, motiv: ok ? undefined : `forme negăsite pe ecran: ${lipsa.join(', ')}`, matrice, modelSchimbat, compactOferit: areCompact }
  }, 10 * 60_000)
  await pasi.pas('t08-fara-text', ['t08-pregatire'], async () => {
    // Rezultatul doar media e accesibil fără text: are nume accesibile și ajunge cu Tab.
    const r = page.locator('[data-proba-doar-media="1"]').first()
    if (!(await r.count())) return { ok: false, motiv: 'răspunsul doar media nu a fost găsit (vezi t08-matrice.json: doarMediaText)' }
    const nume = await r.locator('video,img,button,a').evaluateAll(es => es.map(e => { const n = (e.getAttribute('aria-label') || e.getAttribute('alt') || e.getAttribute('title') || (e as HTMLElement).innerText || '').trim(); return n || `<${e.tagName.toLowerCase()} testid=${e.getAttribute('data-testid') ?? '-'}>` + ' FĂRĂ NUME' }))
    const focusabile = await r.locator('button,a[href],[tabindex="0"],video[controls]').count()
    const ok = nume.length > 0 && nume.every(n => !n.endsWith('FĂRĂ NUME')) && focusabile > 0
    return { ok, motiv: ok ? undefined : `elemente fără nume accesibil sau nefocusabile (${JSON.stringify(nume)}, focusabile=${focusabile})`, nume, focusabile }
  })
  await pasi.pas('t07-actiuni-unice', ['t08-pregatire'], async () => {
    // Fiecare acțiune terminală există o singură dată per element logic (copiere, meniul turei, diff per fișier).
    const dubluri = await page.evaluate(() => {
      const raspunsuri = [...document.querySelectorAll('[data-testid="playlist-assistant-response"]')]
      const out: string[] = []
      raspunsuri.forEach((r, i) => {
        const tura = r.closest('[data-testid^="studio-chat-message-"]') ?? r
        const nume = [...tura.querySelectorAll('button')].filter(b => (b as HTMLElement).getBoundingClientRect().width > 0).map(b => b.getAttribute('aria-label') || b.getAttribute('title') || '').filter(Boolean)
        const c = new Map<string, number>(); nume.forEach(n => c.set(n, (c.get(n) ?? 0) + 1))
        for (const [n, k] of c) if (k > 1 && /copy|copiaz|export|summary|full|undo|anul/iu.test(n)) out.push(`tura ${i}: „${n}” ×${k}`)
      })
      const fisiere = [...document.querySelectorAll('[data-testid^="codevalanche-changed-files"]')].length
      return { out, fisiere }
    })
    const ok = dubluri.out.length === 0
    return { ok, motiv: ok ? undefined : dubluri.out.join('; '), ...dubluri }
  })
  await pasi.pas('t07-raspuns-lung', ['t08-pregatire'], async () => {
    const r = await page.evaluate(() => {
      const raspuns = [...document.querySelectorAll('[data-testid="playlist-assistant-response"]')].find(e => /Paragraful 30/u.test((e as HTMLElement).innerText)) as HTMLElement | undefined
      if (!raspuns) return null
      const h2 = raspuns.querySelector('h2'); const tabel = raspuns.querySelector('table') as HTMLElement | null
      const latime = raspuns.getBoundingClientRect().width
      const parinteTabel = tabel?.parentElement as HTMLElement | null
      return { titluCuCod: !!h2?.querySelector('code'), titluText: h2?.textContent ?? null, tabelLat: !!tabel, tabelNuDepaseste: !tabel || (tabel.getBoundingClientRect().width <= latime + 1 || (parinteTabel ? /(auto|scroll)/u.test(getComputedStyle(parinteTabel).overflowX) : false)),
        overflowPagina: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }
    })
    if (!r) return { ok: false, motiv: 'răspunsul lung nu e pe ecran' }
    const ok = r.titluCuCod && r.tabelLat && r.tabelNuDepaseste && !r.overflowPagina
    return { ok, motiv: ok ? undefined : JSON.stringify(r), ...r }
  })
  await pasi.pas('t07-tastatura', ['t08-pregatire'], async () => {
    // Navigare cu tastatura prin transcript: Tab de 40 de ori; fiecare oprire are nume și inel de focus vizibil.
    await page.locator('[data-testid="playlist-assistant-response"]').first().click({ position: { x: 5, y: 5 } }).catch(() => undefined)
    const opriri: Array<{ t: string | null; n: string; inel: boolean }> = []
    for (let k = 0; k < 40; k++) {
      await page.keyboard.press('Tab')
      opriri.push(await page.evaluate(() => { const e = document.activeElement as HTMLElement; const cs = getComputedStyle(e); return { t: e.getAttribute('data-testid'), n: (e.getAttribute('aria-label') || e.getAttribute('title') || e.innerText || '').trim().slice(0, 40), inel: cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px' || cs.boxShadow !== 'none' } }))
    }
    const faraNume = opriri.filter(o => !o.n).length, faraInel = opriri.filter(o => !o.inel).length
    const ok = faraNume === 0 && faraInel === 0
    writeFileSync(path.join(out, 't07-tastatura.json'), JSON.stringify(opriri, null, 1))
    return { ok, motiv: ok ? undefined : `${faraNume} opriri fără nume, ${faraInel} fără inel de focus vizibil`, opriri: opriri.length, faraNume, faraInel }
  })
  // Selecția în timpul scrierii: textul selectat într-un răspuns vechi rămâne selectat cât agentul scrie.
  await pasi.pas('t08-selectie-in-flux', ['t08-pregatire'], async () => {
    film.reper('T08: selecție în timp ce agentul scrie')
    await a.trimite('Write 40 short numbered lines, one per line, each containing the word FLUX-COR-P. Do not use any tools.')
    await until(async () => (await a.stopVizibil()), 30_000)
    const selectat = await page.evaluate(() => {
      const r = [...document.querySelectorAll('[data-testid="playlist-assistant-response"]')].find(e => /Paragraful 3\b/u.test((e as HTMLElement).innerText))
      const p = r ? [...r.querySelectorAll('p')].find(x => /Paragraful/u.test(x.textContent ?? '')) : null
      if (!p?.firstChild) return null
      const range = document.createRange(); range.setStart(p.firstChild, 0); range.setEnd(p.firstChild, Math.min(30, p.firstChild.textContent!.length))
      const sel = getSelection()!; sel.removeAllRanges(); sel.addRange(range); return sel.toString()
    })
    const esantioane: string[] = []
    for (let k = 0; k < 10 && await a.stopVizibil(); k++) {
      const selectie = await masoaraInterval(700, 100, () => page.evaluate(() => getSelection()?.toString() ?? ''))
      esantioane.push(...selectie.map(x => x.valoare))
    }
    await until(async () => !(await a.stopVizibil()), 120_000)
    const ok = !!selectat && esantioane.length > 0 && esantioane.every(x => x === selectat)
    return { ok, motiv: ok ? undefined : `selecția „${selectat}” s-a pierdut în flux (${esantioane.filter(x => x !== selectat).length}/${esantioane.length})`, selectat, esantioane: esantioane.length }
  })
  // §5.1 · revenirea la aceeași secundă a filmului, în pauză și în redare (conversație -> alt agent -> înapoi).
  const altaConv = async () => { const route = '/api/codevalanche/workspaces/' + encodeURIComponent(a.w.id); return (await api(app, route + '/conversations', 'POST', { title: 'Alt agent COR-P' })).conversation.id as string }
  let alt = ''
  // Același player înainte și după: ancorat după id-ul celui mai apropiat strămoș cu id de mesaj/tură (în conversație sunt mai multe filme cu aceeași sursă).
  let ancoraVideo: string | null = null
  const video = () => ancoraVideo
    ? page.locator(`xpath=//*[@data-testid="studio-assistant-video"][ancestor::*[@data-message-id="${ancoraVideo}" or @data-transcript-message-id="${ancoraVideo}" or @data-turn-id="${ancoraVideo}" or @id="${ancoraVideo}"]]`).first()
    : page.locator('[data-testid="studio-assistant-video"]').first()
  const stareVideo = () => video().evaluate(v => {
    const x = v as HTMLVideoElement
    // Întâi id-urile de mesaj (stabile între montări); id-ul DOM simplu doar ca ultimă soluție.
    let ancora: string | null = null
    for (const at of ['data-message-id', 'data-transcript-message-id', 'data-turn-id']) { const e = x.closest(`[${at}]`); if (e) { ancora = e.getAttribute(at); break } }
    if (!ancora) ancora = (x.closest('[id]') as HTMLElement | null)?.id || null
    return { t: x.currentTime, paused: x.paused, src: x.currentSrc.slice(-40), ancora }
  })
  // Plecarea și revenirea se fac CA O PERSOANĂ: clic pe cardul celeilalte conversații din bara laterală, apoi clic înapoi.
  // (openConversation = page.goto, o reîncărcare a paginii, nu o schimbare de conversație — a dat 0,00 s fals pe rc2 și pe primul final.)
  const carduri = () => page.locator('[data-testid="sidebar-conversation-card"]')
  const playerPregatit = async (redare: boolean) => {
    await video().scrollIntoViewIfNeeded({ timeout: 2500 })
    await expect.poll(() => video().evaluate(el => {
      const v = el as HTMLVideoElement
      // La reîncărcare playerul fără poziție salvată folosește preload="none".
      // Citim și acel zero real, pentru comparația cu poziția de la plecare.
      return { gata: (v.readyState >= 1 || v.preload === 'none') && !v.seeking && !v.error, pauza: v.paused }
    }, undefined, { timeout: 800 }), { timeout: 2500 }).toEqual({ gata: true, pauza: !redare })
  }
  let modSchimbare = 'bara laterală'
  const pleacaSiRevino = async (redare: boolean) => {
    const altCard = carduri().and(page.locator(`[data-codevalanche-sidebar-row="${alt}"]`)).first()
    const acasa = carduri().and(page.locator(`[data-codevalanche-sidebar-row="${a.w.conversationId}"]`)).first()
    if ((await altCard.count()) && (await acasa.count())) {
      await altCard.click()
      await conversatieActiva(page, alt, 2500)
      await video().waitFor({ state: 'hidden', timeout: 2500 })
      await acasa.click()
    } else {
      modSchimbare = 'reîncărcare (cardurile lipsesc din bara laterală)'
      await openConversation(app, { ...a.w, conversationId: alt } as any)
      await conversatieActiva(page, alt, 2500)
      await video().waitFor({ state: 'hidden', timeout: 2500 })
      await a.deschide(false)
    }
    await conversatieActiva(page, a.w.conversationId, 2500)
    await playerPregatit(redare)
  }
  await pasi.pas('s51-video-pauza', ['t08-pregatire'], async () => {
    film.reper('§5.1: film în pauză, plec și revin')
    // Conversația „Alt agent COR-P” se creează ÎNAINTE de film; reîncărcarea care o aduce în bara laterală are loc înainte de măsurătoare.
    if (!alt) { alt = await altaConv(); await a.deschide(false); await conversatieActiva(page, a.w.conversationId, 2500) }
    await video().scrollIntoViewIfNeeded()
    // Diagnostic: sursa fiecărui player și răspunsul HTTP al sursei (un film care nu se încarcă e o constatare, nu o eroare a probei).
    const diag = await page.locator('[data-testid="studio-assistant-video"]').evaluateAll(async vs => Promise.all(vs.map(async v => {
      const x = v as HTMLVideoElement; const src = x.currentSrc || x.getAttribute('src') || x.querySelector('source')?.getAttribute('src') || ''
      let http: number | string = '-'; try { http = (await fetch(src, { method: 'GET', headers: { Range: 'bytes=0-15' } })).status } catch (e) { http = String(e).slice(0, 80) }
      return { tag: x.tagName, src: src.slice(-90), networkState: x.networkState, readyState: x.readyState, eroare: x.error?.code ?? null, http }
    })))
    writeFileSync(path.join(out, 's51-video-diag.json'), JSON.stringify(diag, null, 1))
    try { await redaVideo(video(), 3.2, true) }
    catch (e) { return { ok: false, motiv: `filmul din răspuns nu pornește: ${err(e)}`, diag } }
    const inainte = await stareVideo()
    ancoraVideo = inainte.ancora
    await pleacaSiRevino(false)
    const gasitAcelasi = ancoraVideo ? (await video().count()) > 0 : false
    const dupa = await stareVideo()
    if (!gasitAcelasi) return { ok: false, motiv: `după revenire nu găsesc același player (ancoră ${ancoraVideo})`, inainte, dupa }
    const ok = dupa.paused && Math.abs(dupa.t - inainte.t) <= 0.5
    return { ok, motiv: ok ? undefined : `în pauză la ${inainte.t.toFixed(2)} s, revenit la ${dupa.t.toFixed(2)} s (pauză=${dupa.paused})`, inainte, dupa, modSchimbare }
  })
  await pasi.pas('s51-video-redare', ['t08-pregatire'], async () => {
    film.reper('§5.1: film în redare, plec și revin')
    await redaVideo(video(), 2, false)
    const inainte = await stareVideo()
    const tPlecare = Date.now()
    await pleacaSiRevino(true)
    const dupa = await stareVideo()
    // „aceeași secundă”: reluat de la secunda la care am plecat (± 1,5 s), nu de la 0 și nu sărit cu timpul petrecut în altă parte.
    const secundaOk = dupa.t >= inainte.t - 0.5 && dupa.t <= inainte.t + 1.5 + (dupa.paused ? 0 : 1)
    // Starea de redare la revenire: pe 1.1.78.6 (15d1cd1a0b) filmul revenea ÎN PAUZĂ la secunda lui; ownerul vrea „redare → redare”,
    // reparat în reconstrucția următoare. S51_CERE_REDARE = true pe acea construcție; până atunci starea e doar informație.
    const S51_CERE_REDARE = true
    const revineInRedare = !dupa.paused
    const ok = secundaOk && (!S51_CERE_REDARE || revineInRedare)
    await video().evaluate(v => (v as HTMLVideoElement).pause()).catch(() => undefined)
    return { ok, motiv: ok ? undefined : `în redare la ${inainte.t.toFixed(2)} s, revenit la ${dupa.t.toFixed(2)} s (${revineInRedare ? 'în redare' : 'în pauză'}) după ${s(Date.now() - tPlecare)} s`, inainte, dupa, revineInRedare, cereRedare: S51_CERE_REDARE, modSchimbare }
  })
  // Varianta cu reîncărcarea paginii: DOAR informativă (poziția e ținută în memorie prin proiectare; o reîncărcare o pierde).
  await pasi.informativ('s51-video-reincarcare', await (async () => {
    try {
      await redaVideo(video(), 2, true)
      const inainte = await stareVideo()
      await a.deschide(false); await playerPregatit(false)
      const dupa = await stareVideo()
      return { ok: Math.abs(dupa.t - inainte.t) <= 0.5, nota: 'reîncărcare de pagină (page.goto), nu calea unei persoane; informativ', inainte, dupa }
    } catch (e) { return { ok: false, nota: `nemăsurat: ${String(e).slice(0, 120)}` } }
  })())
  await pasi.pas('t08-video-intre-agenti', ['t08-pregatire'], async () => {
    // Poziția filmului se păstrează între agenți: al doilea agent are propriul film; primul își păstrează poziția.
    const p1 = await stareVideo()
    alt ||= await altaConv()
    await openConversation(app, { ...a.w, conversationId: alt } as any)
    await conversatieActiva(page, alt, 2000)
    const peAlt = await page.locator('[data-testid="studio-assistant-video"]').count()
    await a.deschide(false); await playerPregatit(!p1.paused)
    const p2 = await stareVideo()
    const ok = peAlt === 0 && Math.abs(p2.t - p1.t) <= 0.5
    return { ok, motiv: ok ? undefined : `filmul agentului 1: ${p1.t.toFixed(2)} -> ${p2.t.toFixed(2)}; filme pe agentul 2: ${peAlt}`, p1, p2, filmePeAgentul2: peAlt }
  })
  pasi.deschis('t08-dovezi-media-24-capturi', 'scena §5.2 (24 de capturi de lucru, două imagini finale, resursă indisponibilă) cere un agent care produce capturi; nepregătită în COR-P')
  // T13 · Ctrl+F găsește un șir care există DOAR în ieșirea pliată a unei comenzi, deschide EXACT pasul, Escape restaurează.
  // Cârlige COR-S (fe4e6a275c): li[data-step-id], li[data-step-search-target="true"], [data-testid="codevalanche-step-search-match"].
  const unic = 'ZETA' + Date.now().toString(36).toUpperCase() + 'COR'
  const scroller = () => page.evaluate(uid => {
    let r: Element | null = document.querySelector(`[data-testid="${uid}"]`)
    while (r && r !== document.body) { const cs = getComputedStyle(r); if (/(auto|scroll)/u.test(cs.overflowY) && r.scrollHeight > r.clientHeight + 4) break; r = r.parentElement }
    return r && r !== document.body ? Math.round((r as HTMLElement).scrollTop) : Math.round(scrollY)
  }, ids.userMessage as string)
  const pliuriDeschise = () => page.locator('[data-testid="codevalanche-agent-run-steps-toggle"][aria-expanded="true"], [data-testid="codevalanche-agent-turn-activity-group"] > button[aria-expanded="true"], [data-step-row][aria-expanded="true"]').count()
  const cautaPas = async (moment: string) => {
    const vizibilInainte = await page.getByText(unic).filter({ visible: true }).count()
    const scrollInainte = await scroller(); const pliuriInainte = await pliuriDeschise()
    await composerInput(app).click()
    await page.keyboard.press('Control+f')
    const cautare = page.locator('input[type="search"], input[placeholder*="Search"], input[placeholder*="Caută"]').filter({ visible: true }).first()
    await until(() => cautare.isVisible(), 800)
    if (!(await cautare.count())) return { ok: false, motiv: 'Ctrl+F nu a deschis un câmp de căutare', scrollInainte, pliuriInainte }
    await cautare.fill(unic); await page.keyboard.press('Enter')
    const rezultate = page.getByTestId('sidebar-search-results').locator('button, a, [role="option"]').filter({ hasText: unic })
    await until(async () => await rezultate.count() > 0, 2500)
    const nRez = await rezultate.count()
    if (nRez) await rezultate.first().click()
    const tinta = page.locator('li[data-step-search-target="true"]')
    if (nRez) await until(async () => await tinta.getByTestId('codevalanche-step-search-match').first().isVisible()
      && await tinta.first().evaluate(li => li.contains(document.activeElement)), 2500)
    const nTinta = await tinta.count()
    const stepId = nTinta ? await tinta.first().getAttribute('data-step-id') : null
    const marcaj = tinta.first().getByTestId('codevalanche-step-search-match')
    const marcajText = (await marcaj.count()) ? (await marcaj.first().innerText()).trim() : null
    const comandaInTinta = nTinta ? await tinta.first().evaluate(li => /1\.\.30|i <= 30/u.test(`${li.textContent ?? ''} ${[...li.querySelectorAll('[title]')].map(e => e.getAttribute('title')).join(' ')}`)) : false
    const focusInRand = nTinta ? await tinta.first().evaluate(li => li.contains(document.activeElement)) : false
    // Potrivirea însăși trebuie să fie VIZIBILĂ (nu doar rândul pasului): punctul din mijlocul ei, pe ecran, cade pe ea (nu e ascunsă în derularea internă a ieșirii).
    const marcajVizibil = (await marcaj.count()) ? await marcaj.first().evaluate(m => {
      const r = m.getBoundingClientRect(); if (r.width === 0 || r.height === 0) return { ok: false, top: r.top }
      const x = r.left + Math.min(r.width / 2, 20), y = r.top + r.height / 2
      if (y < 0 || y > innerHeight || x < 0 || x > innerWidth) return { ok: false, top: Math.round(r.top) }
      const e = document.elementFromPoint(x, y); return { ok: !!e && (m === e || m.contains(e) || e.contains(m)), top: Math.round(r.top) }
    }) : { ok: false, top: null }
    const inVedere = marcajVizibil.ok
    if (nTinta) {
      // Captura pentru Maintainer: zona din jurul potrivirii, așa cum e pe ecran (fără derulare făcută de probă).
      const bb = (await marcaj.count()) ? await marcaj.first().boundingBox() : null
      if (bb) await page.screenshot({ path: path.join(out, `t13-marcaj-${moment}.png`), clip: { x: Math.max(0, bb.x - 120), y: Math.max(0, bb.y - 160), width: 900, height: 360 } }).catch(() => undefined)
      else await tinta.first().screenshot({ path: path.join(out, `t13-marcaj-${moment}.png`) }).catch(() => undefined)
    }
    await page.screenshot({ path: path.join(out, `t13-ctrlf-${moment}.png`) }).catch(() => undefined)
    const reguli = { ascunsInainte: vizibilInainte === 0, rezultatGasit: nRez > 0, unSingurPasAles: nTinta === 1, pasulComenzii: comandaInTinta && !!stepId,
      marcajCuSirul: !!marcajText && marcajText.toUpperCase().includes(unic.toUpperCase()), focusPeRand: focusInRand, inVedere }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : (!nTinta && nRez ? 'cârlig lipsă sau pas neales: li[data-step-search-target="true"]; ' : '') + Object.entries(reguli).filter(([, v]) => !v).map(([k]) => k).join(', '),
      reguli, nRez, stepId, marcajText, marcajVizibil, scrollInainte, pliuriInainte }
  }
  let ctrlf: Record<string, any> | null = null
  await pasi.pas('t13-ctrlf-pliat', ['t08-pregatire'], async () => {
    film.reper('T13: comanda cu șirul unic în ieșire')
    await a.trimite(`Run this exact shell command: node -e "for (let i = 1; i <= 30; i++) console.log('linia ' + i); console.log('${unic.slice(0, 4)}' + '${unic.slice(4)}')" . Then reply with the single word GATA-T13. Do not repeat the command output in your reply.`)
    await until(async () => (await a.raspunsuri()).some(t => /GATA-T13/u.test(t)) && !(await a.stopVizibil()), 180_000)
    await until(async () => await page.getByTestId('codevalanche-agent-run-steps-toggle').count() > 0 || (await citestePasi(page)).length > 0, 2000)
    film.reper('T13: Ctrl+F în ieșirea pliată')
    ctrlf = await cautaPas('final')
    return ctrlf as Record<string, unknown> & { ok: boolean }
  })
  await pasi.pas('t13-iesire-restaurare', ['t13-ctrlf-pliat'], async () => {
    // Escape cu focusul în transcriere (pe rândul pasului): marcajul dispare, pliurile și locul revin.
    film.reper('T13: Escape în transcriere')
    await page.locator('li[data-step-search-target="true"]').first().evaluate(li => { const f = li.querySelector('button,[tabindex]') as HTMLElement | null; (f ?? (li as HTMLElement)).focus() }).catch(() => undefined)
    await page.keyboard.press('Escape')
    await until(async () => !(await page.getByTestId('codevalanche-step-search-match').count())
      && await pliuriDeschise() === ctrlf?.pliuriInainte && Math.abs(await scroller() - (ctrlf?.scrollInainte ?? -999)) <= 8, 1500)
    const marcaje = await page.getByTestId('codevalanche-step-search-match').count()
    const pliuri = await pliuriDeschise(), scroll = await scroller()
    const reguli = { marcajDisparut: marcaje === 0, pliuriLaLoc: pliuri === ctrlf?.pliuriInainte, locRestaurat: Math.abs(scroll - (ctrlf?.scrollInainte ?? -999)) <= 8, iesireaAscunsa: (await page.getByText(unic).filter({ visible: true }).count()) === 0 }
    const ok = Object.values(reguli).every(Boolean)
    return { ok, motiv: ok ? undefined : JSON.stringify({ ...reguli, pliuri, pliuriInainte: ctrlf?.pliuriInainte, scroll, scrollInainte: ctrlf?.scrollInainte }), reguli }
  })
  await pasi.pas('t13-ctrlf-dupa-repornire', ['t13-ctrlf-pliat'], async () => {
    film.reper('T13: repornire și aceeași căutare în istoricul salvat'); await film.opreste()
    await app.restart(); await film.porneste(app.page); await enterGuest(app); await a.deschide(false)
    await until(async () => (await a.raspunsuri()).some(t => /GATA-T13/u.test(t)), 3000)
    const r = await cautaPas('repornit') as Record<string, any>
    const acelasiPas = r.stepId !== null && r.stepId === ctrlf?.stepId
    const ok = r.ok === true && acelasiPas
    return { ...r, ok, motiv: ok ? undefined : r.motiv ?? `alt pas ales după repornire (${ctrlf?.stepId} -> ${r.stepId})` }
  })
  // T14 · notificări: tura se încheie cu fereastra în fundal; câte trimiteri ajung la prezentatorul Windows.
  await pasi.pas('t14-o-notificare-fundal', [], async () => {
    throw new CarligLipsa('contorul de trimiteri spre Windows în modul test (prezentatorul nativ nu e observabil din probă) și deschiderea a două ferestre pe aceeași conversație — cerute coordonatorului')
  })
  pasi.deschis('t14-zero-vizibil', 'cere fereastra activă în prim-plan pe desktopul lui Maintainer; proba rulează pe un desktop Windows separat (regula din 25 nov)')
  pasi.deschis('t14-recuperare', 'schimbarea modelului după o scriere cu efect incert, anularea unei aprobări și recuperarea aprobărilor după restart nu sunt pregătite în COR-P')
  film.reper('sfârșit')
}

/** Mesajele conversației de pe disc: registrul vechi (până la migrare) sau magazinul nou (pagini put/remove). */
function mesajePeDisc(meta: string, conversationId: string) {
  const fis = path.join(meta, 'conversation-messages.json')
  if (!existsSync(fis)) return { format: 'absent', total: 0, unice: 0 }
  const doc = JSON.parse(readFileSync(fis, 'utf8'))
  if (!doc.format) { const m = (doc.messages ?? []).filter((x: { conversationId: string }) => x.conversationId === conversationId); return { format: 'vechi', total: m.length, unice: new Set(m.map((x: { id: string }) => x.id)).size } }
  const root = path.join(meta, 'conversation-messages-v2', doc.storeId)
  const rows = new Map<string, number>(); let puse = 0
  for (const dir of existsSync(root) ? readdirSync(root) : []) {
    const pages = path.join(root, dir, 'pages'); if (!existsSync(pages)) continue
    const fisiere = readdirSync(pages).sort((x, y) => Number(x.split('-')[0]) - Number(y.split('-')[0]) || x.localeCompare(y))
    for (const f of fisiere) {
      const pg = JSON.parse(readFileSync(path.join(pages, f), 'utf8'))
      if (pg.conversationId !== conversationId) continue
      for (const op of pg.operations ?? []) { if (op.kind === 'remove') rows.delete(op.id); else { rows.set(op.message.id, (rows.get(op.message.id) ?? 0) + 1); puse++ } }
    }
  }
  return { format: 'nou', total: rows.size, unice: rows.size, operatiiPut: puse }
}

// =====================================================================================================================
// GRUPUL istoric · T15 (5.000 de mesaje), accesibilitate automatizabilă
// =====================================================================================================================
async function grupIstoric(app: StachetaApp, pasi: Pasi, film: Filmare) {
  const page = paginaVie(app)
  const a = new Atelier(app, 'claude-code', 'I')
  const N = 5000
  const lungPrompt = (i: number) => `Prompt lung ${i}: ` + 'cuvânt '.repeat(110) + `SFARSIT-${i}`
  await pasi.pas('t15-istoric-5000', [], async () => {
    await a.proiect({ 'README.md': '# istoric 5000\n' }, undefined, { selecteazaAgentul: false })
    // Metadatele proiectului (conversations.json, mesajele) stau în profil: live/projects/local-dev/<workspaceId>/.creator.
    const meta = path.join(app.profileRoot, 'live', 'projects', 'local-dev', a.w.id, '.creator')
    if (!existsSync(path.join(meta, 'conversations.json'))) return { ok: false, motiv: `cârlig lipsă: dosarul de metadate al proiectului nu e unde îl așteaptă proba (${meta})` }
    const fis = path.join(meta, 'conversation-messages.json')
    const existent = existsSync(fis) ? JSON.parse(readFileSync(fis, 'utf8')) : null
    if (existent?.format) return { ok: false, motiv: 'proiectul nou are deja magazinul nou de mesaje; registrul vechi nu se mai poate semăna (cârlig lipsă: semănare de istoric în modul test)' }
    // Registrul vechi (pre-R14), în profilul de probă: aplicația îl migrează la prima scriere, îl citește până atunci.
    await app.stop()
    const start = Date.parse('2026-11-01T08:00:00.000Z')
    const messages = Array.from({ length: N }, (_, i) => {
      const user = i % 2 === 0
      const body = user ? (i % 10 === 0 ? lungPrompt(i) : `Întrebarea ${i} COR-P`) : `Răspunsul ${i} COR-P.\n\nParagraful A al mesajului ${i}.\n\nParagraful B al mesajului ${i}.`
      return { id: `corp-istoric-${i}`, conversationId: a.w.conversationId, role: user ? 'user' : 'assistant', title: user ? 'Prompt' : 'Răspuns', body,
        createdAt: new Date(start + i * 1000).toISOString(), modelId: 'claude:claude-haiku-5-5', originConversationId: null, runId: null, runStatus: null }
    })
    writeFileSync(fis, JSON.stringify({ workspaceId: a.w.id, messages }))
    await app.restart(); await enterGuest(app); await film.porneste(app.page)
    const t = Date.now()
    await a.deschide(false)
    const vazut = await until(async () => (await app.page.getByText('Răspunsul 4999 COR-P.').filter({ visible: true }).count()) > 0, 60_000)
    film.reper('istoricul de 5.000 de mesaje deschis')
    const peDisc = mesajePeDisc(meta, a.w.conversationId)
    const ok = vazut.ok
    return { ok, motiv: ok ? undefined : 'ultimul mesaj nu apare în 60 s', secPrimaDeschidere: s(Date.now() - t), peDisc }
  }, 10 * 60_000)
  await pasi.pas('t03-istoric-format-vechi', ['t15-istoric-5000'], async () => {
    // Istoricul creat în formatul vechi: după redeschidere, același număr de mesaje, fără dubluri.
    const meta = path.join(app.profileRoot, 'live', 'projects', 'local-dev', a.w.id, '.creator')
    const m1 = mesajePeDisc(meta, a.w.conversationId)
    await film.opreste(); await app.restart(); await enterGuest(app); await film.porneste(app.page); await a.deschide(false)
    const ultim = await until(async () => (await app.page.getByText('Răspunsul 4999 COR-P.').filter({ visible: true }).count()) > 0, 60_000)
    await until(() => mesajePeDisc(meta, a.w.conversationId).total >= N, 2000)
    const m2 = mesajePeDisc(meta, a.w.conversationId)
    const ok = m1.total === N && m2.total === N && m2.unice === N && ultim.ok
    return { ok, motiv: ok ? undefined : `înainte ${JSON.stringify(m1)}, după ${JSON.stringify(m2)}, ultimul mesaj pe ecran=${ultim.ok} (aștept ${N})`, inainte: m1, dupa: m2 }
  })
  // 30 de deschideri: de la clicul pe conversație până la primul cadru cu ultimul mesaj pe ecran.
  const masoaraCadru = (sel: string, txt: string) => page.evaluate(({ sel, txt }) => new Promise<number>(res => {
    const t0 = performance.now()
    const verifica = () => { const e = [...document.querySelectorAll(sel)].find(x => (x.textContent ?? '').includes(txt) && (x as HTMLElement).getBoundingClientRect().height > 0); if (e) requestAnimationFrame(() => res(performance.now() - t0)); else if (performance.now() - t0 > 10000) res(NaN); else requestAnimationFrame(verifica) }
    ;(window as any).__corpPornire = verifica
  }), { sel, txt })
  await pasi.pas('t15-30-deschideri', ['t15-istoric-5000'], async () => {
    film.reper('T15: 30 de deschideri')
    const route = '/api/codevalanche/workspaces/' + encodeURIComponent(a.w.id)
    const alta = (await api(app, route + '/conversations', 'POST', { title: 'Scurtă COR-P' })).conversation.id as string
    const rand = (id: string) => page.locator(`[data-codevalanche-sidebar-row="${id}"], a[href*="conversationId=${encodeURIComponent(id)}"]`).filter({ visible: true }).first()
    await openConversation(app, { ...a.w, conversationId: alta } as any)
    await conversatieActiva(page, alta, 1500)
    await until(async () => await rand(a.w.conversationId).count() > 0, 1500)
    if (!(await rand(a.w.conversationId).count())) return { ok: false, motiv: 'cârlig lipsă: rândul conversației în bara laterală (data-codevalanche-sidebar-row)' }
    const timpi: number[] = []
    for (let k = 0; k < 30; k++) {
      const p = masoaraCadru('[data-testid="playlist-assistant-response"]', 'Răspunsul 4999 COR-P.')
      await page.evaluate(() => { const go = (window as any).__corpPornire; document.addEventListener('pointerdown', () => go(), { once: true, capture: true }) })
      await rand(a.w.conversationId).click()
      timpi.push(await p)
      await rand(alta).click()
      await conversatieActiva(page, alta, 600)
      await page.getByTestId('playlist-assistant-response').filter({ hasText: 'Răspunsul 4999 COR-P.' }).first().waitFor({ state: 'hidden', timeout: 600 })
    }
    const st = stats(timpi.filter(Number.isFinite))
    writeFileSync(path.join(out, 't15-deschideri.json'), JSON.stringify({ timpi, st }, null, 1))
    let comparatie: unknown = null
    if (BAZA_T15 && existsSync(BAZA_T15)) { const b = JSON.parse(readFileSync(BAZA_T15, 'utf8')); comparatie = { bazaP95: b.st?.p95, candidatP95: st.p95, inrautatire: st.p95 > (b.st?.p95 ?? Infinity) * 1.15 + 10 } }
    const ok = st.n === 30 && !(comparatie as any)?.inrautatire
    pasi.informativ('t15-tinta-100ms', { ok: st.p95 <= 100, p95: st.p95, verdict: st.p95 <= 100 ? 'țintă atinsă' : 'Ținta de răspuns neatinsă' })
    return { ok, motiv: ok ? undefined : st.n !== 30 ? `doar ${st.n}/30 măsurători` : 'înrăutățire față de bază', ...st, comparatie, conditii: 'WebView2 în aplicația extrasă, desktop separat, fereastră 1500x1000, zoom 100%' }
  }, 10 * 60_000)
  await pasi.pas('t15-30-pliuri', ['t15-istoric-5000'], async () => {
    // Același tip de grup (promptul lung pliat), 30 de deschideri: clic -> primul cadru cu conținutul desfăcut.
    await a.deschide(false)
    await expect(page.getByText('Răspunsul 4999 COR-P.').first()).toBeVisible({ timeout: 2000 })
    const timpi: number[] = []
    const pliu = () => page.getByTestId('studio-user-message-fold-toggle').filter({ visible: true }).first()
    for (let k = 0; k < 6 && !(await pliu().count()); k++) await deruleaza(page, -1200, 500)
    if (!(await pliu().count())) return { ok: false, motiv: 'cârlig lipsă: studio-user-message-fold-toggle nu e pe ecran pentru promptul lung' }
    for (let k = 0; k < 30; k++) {
      const buton = pliu()
      if ((await buton.getAttribute('aria-expanded')) === 'true') {
        await buton.click()
        await expect(buton).toHaveAttribute('aria-expanded', 'false', { timeout: 300 })
      }
      const p = page.evaluate(() => new Promise<number>(res => { document.addEventListener('pointerdown', ev => { const t0 = ev.timeStamp; const b = (ev.target as Element).closest('button'); const f = () => { if (b?.getAttribute('aria-expanded') === 'true') requestAnimationFrame(() => res(performance.now() - t0)); else if (performance.now() - t0 > 5000) res(NaN); else requestAnimationFrame(f) }; f() }, { once: true, capture: true }) }))
      await buton.click(); timpi.push(await p)
      await expect(buton).toHaveAttribute('aria-expanded', 'true', { timeout: 250 })
      await buton.click()
      await expect(buton).toHaveAttribute('aria-expanded', 'false', { timeout: 250 })
    }
    const st = stats(timpi.filter(Number.isFinite))
    const ok = st.n === 30
    pasi.informativ('t15-pliuri-tinta-100ms', { ok: st.p95 <= 100, p95: st.p95 })
    return { ok, motiv: ok ? undefined : `doar ${st.n}/30 pliuri deschise (cârlig: butonul de desfacere al promptului lung cu aria-expanded)`, ...st }
  }, 8 * 60_000)
  await pasi.pas('t15-ancora-paragraf', ['t15-istoric-5000'], async () => {
    // Ancora în paragraful citit: urc în istoric, citesc „Paragraful B al mesajului k”, plec și revin -> același paragraf, aceeași înălțime.
    for (let k = 0; k < 8; k++) await deruleaza(page, -2500, 400)
    await until(async () => page.getByTestId('playlist-assistant-response').locator('p').filter({ hasText: 'Paragraful B' })
      .evaluateAll(ps => ps.some(p => p.getBoundingClientRect().top >= 0 && p.getBoundingClientRect().bottom <= innerHeight)), 1500)
    const tinta = await page.evaluate(() => { const p = [...document.querySelectorAll('[data-testid="playlist-assistant-response"] p')].find(x => /Paragraful B/u.test(x.textContent ?? '') && x.getBoundingClientRect().top > 150 && x.getBoundingClientRect().bottom < innerHeight - 150); return p ? { text: p.textContent, top: Math.round(p.getBoundingClientRect().top) } : null })
    if (!tinta) return { ok: false, motiv: 'niciun paragraf de ancoră pe ecran după urcare' }
    const route = '/api/codevalanche/workspaces/' + encodeURIComponent(a.w.id)
    const alta = (await api(app, route + '/conversations', 'POST', { title: 'Ancoră COR-P' })).conversation.id as string
    await openConversation(app, { ...a.w, conversationId: alta } as any)
    await conversatieActiva(page, alta, 1500)
    await a.deschide(false)
    await until(async () => page.getByTestId('playlist-assistant-response').locator('p')
      .evaluateAll((ps, text) => ps.some(p => p.textContent === text), tinta.text), 3000)
    const dupa = await page.evaluate(t => { const p = [...document.querySelectorAll('[data-testid="playlist-assistant-response"] p')].find(x => x.textContent === t); return p ? Math.round(p.getBoundingClientRect().top) : null }, tinta.text)
    const ok = dupa !== null && Math.abs(dupa - tinta.top) <= 24
    return { ok, motiv: ok ? undefined : `paragraful „${tinta.text}” era la ${tinta.top}px, după revenire ${dupa ?? 'nu e pe ecran'}`, tinta, dupa }
  })
  await pasi.pas('t15-tastatura', ['t15-istoric-5000'], async () => {
    // Tab / Enter / Escape în istoric: Enter pe promptul pliat îl desface, Escape nu pierde focusul în <body>.
    const buton = page.locator('[data-testid="studio-user-message-fold-toggle"][aria-expanded="false"]').filter({ visible: true }).first()
    if (!(await buton.count())) return { ok: false, motiv: 'niciun pliu de prompt lung pe ecran' }
    await buton.focus(); await page.keyboard.press('Enter')
    await until(() => page.evaluate(() => document.activeElement?.getAttribute('aria-expanded') === 'true'), 500)
    const deschisCuEnter = await page.evaluate(() => document.activeElement?.getAttribute('aria-expanded') === 'true')
    await page.keyboard.press('Escape')
    await until(() => page.evaluate(() => document.activeElement !== document.body), 300)
    const focusNuInBody = await page.evaluate(() => document.activeElement !== document.body)
    await page.keyboard.press('Tab'); const dupaTab = await page.evaluate(() => (document.activeElement as HTMLElement)?.getAttribute('aria-label') || (document.activeElement as HTMLElement)?.innerText?.slice(0, 30) || '')
    const ok = deschisCuEnter && focusNuInBody && !!dupaTab
    return { ok, motiv: ok ? undefined : JSON.stringify({ deschisCuEnter, focusNuInBody, dupaTab }), deschisCuEnter, focusNuInBody, dupaTab }
  })
  await pasi.pas('t15-arbore-accesibilitate', ['t15-istoric-5000'], async () => {
    // Ce citește UIA/Narrator vine din arborele de accesibilitate Chromium: roluri și nume pentru controalele principale.
    const cdp = await page.context().newCDPSession(app.page)
    const { nodes } = await cdp.send('Accessibility.getFullAXTree') as { nodes: Array<{ role?: { value: string }; name?: { value: string }; ignored?: boolean }> }
    await cdp.detach().catch(() => undefined)
    const vizibile = nodes.filter(n => !n.ignored)
    const butoaneFaraNume = vizibile.filter(n => ['button', 'link', 'menuitem', 'textbox', 'combobox', 'checkbox'].includes(n.role?.value ?? '') && !(n.name?.value ?? '').trim()).length
    const roluri = [...new Set(vizibile.map(n => n.role?.value).filter(Boolean))]
    const areLog = roluri.some(r => ['log', 'feed', 'list', 'article'].includes(r as string))
    writeFileSync(path.join(out, 't15-ax.json'), JSON.stringify({ total: vizibile.length, roluri, butoaneFaraNume }, null, 1))
    const ok = butoaneFaraNume === 0 && areLog
    return { ok, motiv: ok ? undefined : `${butoaneFaraNume} controale fără nume accesibil; rol de listă/jurnal pentru transcript=${areLog}`, butoaneFaraNume, roluri: roluri.length }
  })
  const controaleVizibile = () => page.evaluate(({ send, comp }) => {
    const v = (sel: string) => { const e = document.querySelector(sel) as HTMLElement | null; if (!e) return null; const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, inEcran: r.bottom <= innerHeight && r.right <= innerWidth && r.width > 0 } }
    return { composer: v(`[data-testid="${comp}"]`), send: v(`[data-testid="${send}"]`) ?? v('[data-testid="composer-voice-mode-start"]'), overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }
  }, { send: ids.send, comp: ids.composer })
  await pasi.pas('t15-contrast-ridicat', ['t15-istoric-5000'], async () => {
    const cdp = await page.context().newCDPSession(app.page)
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }, { name: 'prefers-contrast', value: 'more' }] })
    await page.waitForFunction(() => matchMedia('(forced-colors: active)').matches && matchMedia('(prefers-contrast: more)').matches, undefined, { timeout: 1200 })
    await page.screenshot({ path: path.join(out, 't15-contrast-ridicat.png') }).catch(() => undefined)
    const c = await controaleVizibile()
    const contur = await page.getByTestId(ids.composer).first().evaluate(e => { let x: HTMLElement | null = e as HTMLElement; for (let i = 0; i < 5 && x; i++, x = x.parentElement) { const cs = getComputedStyle(x); if (cs.borderStyle !== 'none' && cs.borderWidth !== '0px') return true } return false }).catch(() => false)
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }); await cdp.detach().catch(() => undefined)
    const ok = !!c.composer?.inEcran && !!c.send?.inEcran && contur
    return { ok, motiv: ok ? undefined : JSON.stringify({ ...c, contur }), ...c, contur, nota: 'emulat prin CDP (forced-colors), nu tema Windows' }
  })
  await pasi.pas('t15-zoom-200', ['t15-istoric-5000'], async () => {
    const cdp = await page.context().newCDPSession(app.page)
    const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.round(vp.w / 2), height: Math.round(vp.h / 2), deviceScaleFactor: 2, mobile: false })
    await page.waitForFunction(vp => innerWidth === Math.round(vp.w / 2) && innerHeight === Math.round(vp.h / 2) && devicePixelRatio === 2, vp, { timeout: 1500 })
    await page.screenshot({ path: path.join(out, 't15-zoom-200.png') }).catch(() => undefined)
    const c = await controaleVizibile()
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach().catch(() => undefined)
    const ok = !!c.composer?.inEcran && !!c.send?.inEcran && !c.overflowX
    return { ok, motiv: ok ? undefined : JSON.stringify(c), ...c, nota: '200% emulat ca lățime CSS la jumătate + densitate 2' }
  })
  pasi.deschis('t15-narrator', 'observator: ce rostește Narrator și ordinea anunțurilor cer un ascultător uman; automat sunt doar rolurile, numele și ordinea focusului (t15-arbore-accesibilitate, t15-tastatura)')
  pasi.deschis('t15-flux-activ-si-preferinta-miscare', 'măsurarea cu flux activ în istoricul de 5.000 și schimbarea „reduce motion” în direct nu sunt pregătite; cer agent real în conversația lungă')
  film.reper('sfârșit')
}

// =====================================================================================================================
test(`Proba Chat COR-P (${GRUP})`, async () => {
  test.setTimeout(75 * 60_000)
  const umbra: { app?: StachetaApp } = {}
  const pasi = new Pasi(n => umbra.app?.page?.screenshot({ path: path.join(out, n + '.png') }).catch(() => undefined) ?? Promise.resolve())
  const film = new Filmare(GRUP)
  let neprobat: Neprobat | null = null
  rec('rulare', { ok: true, informativ: true, obligatorii: OBLIGATORII[GRUP] })
  try {
    let pornit = false
    try {
      const app = await StachetaApp.launch(); umbra.app = app
      await film.porneste(app.page)
      await enterGuest(app)
      if (ADAPTOR) await adaptorConectat(app, ADAPTOR)
      else if (GRUP !== 'istoric' && !REDESCHIS_DOAR) await claudeConectat(app)
      // Din 1.1.81 („Plan in chat” 2.2/2.3) pașii stau în spatele liniei de stare cât lucrează agentul și tura
      // terminată se pliază sub „Worked for …”. Proba citește ordinea și pașii, așa că pornește cu preferința
      // „Always expand activity” (aceeași cheie ca setarea din aplicație), care arată tot în ordine, ca înainte.
      await app.page.evaluate(() => { localStorage.setItem('codevalanche.transcript.density', 'expanded'); window.dispatchEvent(new StorageEvent('storage', { key: 'codevalanche.transcript.density' })) })
      rec('densitate', { ok: true, informativ: true, valoare: await app.page.evaluate(() => localStorage.getItem('codevalanche.transcript.density')) })
      const pulse = await app.pulse()
      // Inventarul adaptoarelor (T04): ce e efectiv disponibil în profilul de probă.
      const inv = await modelsInventory(app, 'fresh').catch(() => null)
      const adaptoare = [...new Set((inv?.entries ?? []).map(r => `${r.harnessId}:${r.kind}:${r.method ?? ''}`))]
      rec('pornire', { ok: true, versiune: pulse.version, pid: pulse.pid, adaptoare })
      pornit = true
      if (GRUP === 'chat' && !ADAPTOR && !T05_DOAR) {
        for (const [h, nume] of [['codex', 'Codex'], ['gemini', 'Gemini CLI'], ['antigravity', 'Antigravity'], ['local', 'adaptor local (LM Studio / Ollama)']] as const) {
          const are = adaptoare.some(x => x.toLowerCase().includes(h))
          pasi.deschis(`t04-${h}`, are ? `${nume} apare în inventar, dar scenariul de coadă e scris doar pentru Claude; rulat manual nu` : `lipsește contul: ${nume} nu e conectat în profilul de probă (doar conectarea Claude e copiată, regula lui Maintainer)`, { inInventar: are })
        }
      }
    } catch (c) { if (c instanceof Neprobat) neprobat = c; else if (!pornit) { rec('pornire', { ok: false, eroare: err(c) }); pasi.primaCauza = 'pornire: ' + err(c) } else throw c }
    if (pornit && !neprobat) {
      const app = umbra.app!
      if (GRUP === 'chat' && REDESCHIS_DOAR) await grupRedeschisDoar(app, pasi, film)
      else if (GRUP === 'chat' && ADAPTOR) await grupAdaptor(app, pasi, film)
      else if (GRUP === 'chat' && T05_DOAR) await grupT05Claude(app, pasi, film)
      else if (GRUP === 'chat') await grupChat(app, pasi, film)
      else if (GRUP === 'erori') await grupErori(app, pasi, film)
      else if (GRUP === 'continut') await grupContinut(app, pasi, film)
      else await grupIstoric(app, pasi, film)
    }
  } catch (c) {
    if (c instanceof Neprobat) neprobat = c
    else { rec('intrerupere', { ok: false, informativ: true, eroare: err(c) }); pasi.primaCauza ??= 'întrerupere: ' + err(c) }
  } finally {
    if (neprobat) writeFileSync(path.join(out, 'neprobat.json'), JSON.stringify({ adaptor: ADAPTOR, motiv: neprobat.motiv, detalii: neprobat.detalii }, null, 1))
    try {
      pasi.inchide()
    } finally {
      await film.opreste()
      await umbra.app?.stop().catch(() => undefined)
    }
    const v = await film.codeaza().catch(c => ({ ok: false, eroare: err(c) }))
    // Decizia ownerului (5 dec): fără filme de livrat; filmarea rămâne doar jurnal de depanare și nu intră în verdict.
    // verifica-pasi.mjs (al lui COR-T, comun) cere rândul „video”: îl scriem ca cerință îndeplinită, informativ, cu rezultatul real al codării alături.
    rec('video', { ok: true, informativ: true, nota: 'filmarea e doar jurnal de depanare (decizia ownerului 5 dec), nu intră în verdict', codare: v })
  }
  const { verdictPasi } = await import(pathToFileURL(path.join(PROBA_DIR, 'verifica-pasi.mjs')).href)
  const v = verdictPasi(readFileSync(PASI_JSONL, 'utf8'), OBLIGATORII[GRUP])
  writeFileSync(path.join(out, 'verdict-spec.json'), JSON.stringify(v, null, 1))
  if (!v.ok) throw new Error(`Grupul ${GRUP} ROȘU: ${v.obligatoriiVerzi}/${v.obligatoriiTotal}. ${v.motive.slice(0, 4).join(' | ')}`)
})

export const _cadre = (dir: string) => existsSync(dir) ? readdirSync(dir).length : 0
