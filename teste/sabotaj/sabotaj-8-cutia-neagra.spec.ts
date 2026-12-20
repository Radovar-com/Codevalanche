// Proba 8 (P28, 28 nov 2026): cutia neagră pe aplicația instalată. Treapta 1, „închid și revin, totul e la loc”.
//   A · moarte bruscă: după o bătaie (70 s), procesul aplicației e oprit după PID; pornirea următoare scrie o cutie.
//   B · închidere curată: nicio cutie nouă, iar marcajul sesiunii vechi are endedAtMs.
//   C · moarte în timpul lucrului: cutia are rânduri ale rulării oprite în run-trace.log.
//   D · cade rendererul paginii: aplicația trăiește, cutie page_process_failed și minidump WebView2.
//   E · o moarte a paginii, o reîncărcare: Studio-ul revine, textul netrimis e în căsuță.
//   F · a treia moarte a paginii în zece minute: pagina de oprire, cu butonul de repornire (captură pentru Maintainer).
//       Butonul nu e apăsat aici: repornirea ar porni aplicația în afara probei, fără PID-ul ei.
// Fiecare dintre A–E de SABOTAJ_CUTIE_RUNDE ori (implicit 3). Procesele se opresc numai după PID.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { composerInput } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier, scriptTicuri } from '../examen/atelier.ts'
import { arbore, toateProcesele } from './procese.ts'

const RUNDE = Number(getEnvironment().SABOTAJ_CUTIE_RUNDE || 3)
const jurnale = (app: StachetaApp) => path.join(app.profileRoot, 'live', 'logs')
const cutii = (app: StachetaApp) => {
  const dir = path.join(jurnale(app), 'crash-box')
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.json')).sort() : []
}
const cutie = (app: StachetaApp, name: string) => JSON.parse(readFileSync(path.join(jurnale(app), 'crash-box', name), 'utf8')) as {
  reason: string; detail: Record<string, unknown>; session: Record<string, unknown> | null; logs: Record<string, string>
}
const mainLog = (app: StachetaApp) => { try { return readFileSync(path.join(jurnale(app), 'main.log'), 'utf8') } catch { return '' } }
const marcaj = (app: StachetaApp) => { try { return JSON.parse(readFileSync(path.join(jurnale(app), 'session.json'), 'utf8')) as Record<string, unknown> } catch { return null } }
const noi = (inainte: string[], dupa: string[]) => dupa.filter(name => !inainte.includes(name))

function fisiereMinidump(app: StachetaApp) {
  const profil = path.join(realpathSync(app.appData), path.basename(app.profileRoot))
  const crashpad = path.join(profil, 'live', 'webview2', 'main-studio', 'EBWebView', 'Crashpad')
  return ['', 'reports', 'pending', 'completed'].flatMap(subfolder => {
    const dir = path.join(crashpad, subfolder)
    try {
      if (path.relative(dir, realpathSync(dir)) !== '') throw new Error('Dosarul Crashpad a fost redirecționat.')
      return readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && /\.dmp$/iu.test(entry.name))
        .map(entry => path.join(dir, entry.name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  })
}

function areAntetMinidump(fisier: string) {
  try {
    if (path.relative(fisier, realpathSync(fisier)) !== '') return false
    const fd = openSync(fisier, 'r')
    try {
      const antet = Buffer.alloc(4)
      return readSync(fd, antet, 0, antet.length, 0) === antet.length && antet.toString('latin1') === 'MDMP'
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

/** Procesul care desenează pagina: copilul WebView2 al aplicației cu --type=renderer (nu cel al unei extensii). */
function procesulPaginii(app: StachetaApp) {
  const toate = arbore(toateProcesele(), app.pid)
  const desenatori = toate.filter(p => /^msedgewebview2\.exe$/iu.test(p.nume) && p.comanda.includes('--type=renderer') && !p.comanda.includes('--extension-process'))
  return desenatori[0]?.pid ?? 0
}
async function omoaraPagina(app: StachetaApp) {
  // Lista proceselor e o fotografie: un desenator care tocmai se închidea (după o repornire) nu mai există la oprire.
  for (let incercare = 1; incercare <= 10; incercare++) {
    const pid = procesulPaginii(app)
    if (pid) try { process.kill(pid); return pid } catch { /* deja dispărut: altă fotografie */ }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('nu am găsit procesul paginii în 10 s')
}
const asteapta = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const studioVizibil = async (app: StachetaApp) => composerInput(app).isVisible().catch(() => false)

test.describe.configure({ mode: 'serial' })

test('Cutia neagră A · moarte bruscă lasă o cutie la pornirea următoare', async ({}, info) => {
  test.setTimeout((RUNDE * 4 + 2) * 60_000)
  const app = await StachetaApp.launch()
  try {
    for (let runda = 1; runda <= RUNDE; runda++) {
      await pas(info, app, `Runda ${runda}: pornești, aștepți o bătaie, aplicația moare brusc, o pornești din nou`, 'O cutie nouă unclean_exit, cu bătaia și memoria; „previous session did not close” în main.log', async () => {
        const inainte = cutii(app)
        await app.page.waitForTimeout(70_000)
        const oprireLa = Date.now()
        await app.omoara()
        await app.restart()
        await expect.poll(() => noi(inainte, cutii(app)).length, { timeout: 30_000 }).toBe(1)
        const nume = noi(inainte, cutii(app))[0]!
        const c = cutie(app, nume)
        const o = { nume, reason: c.reason, lastBeatAtMs: c.session?.lastBeatAtMs, privateMb: c.session?.privateMb, mainLog: (c.logs['main.log'] ?? '').length, oprireLa, anunt: mainLog(app).includes('previous session did not close') }
        info.annotations.push({ type: 'cutie-A', description: JSON.stringify({ runda, ...o }) })
        expect(o.reason).toBe('unclean_exit')
        expect(nume).toMatch(/-unclean_exit\.json$/u)
        expect(typeof o.lastBeatAtMs).toBe('number')
        expect(oprireLa - Number(o.lastBeatAtMs)).toBeLessThanOrEqual(70_000)
        expect(typeof o.privateMb).toBe('number')
        expect(o.mainLog).toBeGreaterThan(0)
        expect(o.anunt).toBe(true)
      })
    }
  } finally { await app.stop() }
})

test('Cutia neagră B · o închidere curată nu lasă nicio cutie', async ({}, info) => {
  test.setTimeout((RUNDE * 4 + 2) * 60_000)
  const app = await StachetaApp.launch()
  try {
    for (let runda = 1; runda <= RUNDE; runda++) {
      await pas(info, app, `Runda ${runda}: pornești, aștepți o bătaie, închizi normal, pornești din nou`, 'Nicio cutie nouă; sesiunea veche avea endedAtMs', async () => {
        const inainte = cutii(app)
        await app.page.waitForTimeout(70_000)
        await app.stop()
        const vechi = marcaj(app)
        await app.restart()
        await app.page.waitForTimeout(5000)
        const o = { cutiiNoi: noi(inainte, cutii(app)), endedAtMs: vechi?.endedAtMs ?? null }
        info.annotations.push({ type: 'cutie-B', description: JSON.stringify({ runda, ...o }) })
        expect(o.cutiiNoi).toEqual([])
        expect(typeof o.endedAtMs).toBe('number')
      })
    }
  } finally { await app.stop() }
})

test('Cutia neagră C · moarte în timpul lucrului: cutia are rândurile rulării (Claude)', async ({}, info) => {
  test.setTimeout((RUNDE * 6 + 4) * 60_000)
  const app = await StachetaApp.launch()
  try {
    for (let runda = 1; runda <= RUNDE; runda++) {
      const a = new Atelier(app, 'claude-code', `P28C${runda}`)
      await pas(info, app, `Runda ${runda}: ai un proiect deschis, cu agentul ales`, 'Căsuța e gata de scris', async () => {
        await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
      })
      await pas(info, app, `Runda ${runda}: ceri o treabă lungă, aplicația moare cât lucrează, o pornești din nou`, 'O cutie nouă unclean_exit, cu rânduri ale rulării în run-trace.log', async () => {
        const inainte = cutii(app)
        await a.trimite('Run the foreground shell command node tic.cjs and wait for it to end. Then reply DONE.')
        await expect.poll(() => a.stopVizibil(), { timeout: 90_000 }).toBe(true)
        await app.page.waitForTimeout(8000)
        await app.omoara()
        await app.restart()
        await expect.poll(() => noi(inainte, cutii(app)).length, { timeout: 30_000 }).toBe(1)
        const nume = noi(inainte, cutii(app))[0]!
        const c = cutie(app, nume)
        const trace = c.logs['run-trace.log'] ?? ''
        info.annotations.push({ type: 'cutie-C', description: JSON.stringify({ runda, nume, reason: c.reason, runTrace: trace.length, ultimele: trace.slice(-300) }) })
        expect(c.reason).toBe('unclean_exit')
        expect(trace.trim().length).toBeGreaterThan(0)
      })
    }
  } finally { await app.stop() }
})

test('Cutia neagră D · cade rendererul paginii: aplicația trăiește și lasă o cutie și un minidump', async ({}, info) => {
  test.setTimeout((RUNDE * 2 + 2) * 60_000)
  const app = await StachetaApp.launch()
  try {
    for (let runda = 1; runda <= RUNDE; runda++) {
      await pas(info, app, `Runda ${runda}: cade rendererul paginii de probă`, 'Aceeași aplicație rămâne în viață, cu render_process_exited în cutie și un minidump nou', async () => {
        const inainte = cutii(app)
        const dumpuriInainte = new Set(fisiereMinidump(app).map(fisier => path.basename(fisier).toLowerCase()))
        const randuriInainte = mainLog(app).split('a page process ended').length
        const { pid, runId } = app
        const sesiune = await app.context.newCDPSession(app.page)
        let eroareCdp: unknown
        // Un renderer căzut poate închide sesiunea înainte să răspundă la comandă.
        void sesiune.send('Page.crash').catch(error => {
          if (!(error instanceof Error) || !/(?:target|session|page) (?:crashed|closed)|Target page, context or browser has been closed/iu.test(error.message)) {
            eroareCdp = error
          }
        })
        let nume: string | undefined
        await expect.poll(() => {
          if (eroareCdp !== undefined) throw eroareCdp
          nume = noi(inainte, cutii(app)).find(name => name.endsWith('-page_process_failed.json') && cutie(app, name).detail.kind === 'render_process_exited')
          const minidump = fisiereMinidump(app).some(fisier => !dumpuriInainte.has(path.basename(fisier).toLowerCase()) && areAntetMinidump(fisier))
          return { inViata: app.isRunning(), cutie: Boolean(nume), minidump, anunt: mainLog(app).split('a page process ended').length > randuriInainte }
        }, { timeout: 30_000 }).toEqual({ inViata: true, cutie: true, minidump: true, anunt: true })
        expect(await app.reataseaza(), 'proba regăsește pagina aceleiași aplicații').toBe(true)
        expect(await app.pulse()).toMatchObject({ pid, runId, testMode: true })
        const o = { pid, inViata: app.isRunning(), nume, kind: 'render_process_exited', minidump: true, anunt: true }
        info.annotations.push({ type: 'cutie-D', description: JSON.stringify({ runda, ...o }) })
        // Între runde: aplicația pornită din nou, ca a treia moarte să nu pornească pagina de oprire (aceea e F).
        await app.restart()
      })
    }
  } finally { await app.stop() }
})

test('Cutia neagră E · o moarte a paginii, o reîncărcare: Studio-ul revine cu textul netrimis', async ({}, info) => {
  test.setTimeout((RUNDE * 2 + 2) * 60_000)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'P28E')
  try {
    await pas(info, app, 'Ai un proiect deschis', 'Căsuța e gata de scris', async () => { await a.proiect({ 'citeste.txt': 'E\n' }) })
    for (let runda = 1; runda <= RUNDE; runda++) {
      await pas(info, app, `Runda ${runda}: scrii fără să trimiți, procesul paginii moare`, 'Studio-ul revine, nu o pagină albă; textul e în căsuță; „page reloaded after its process ended”', async () => {
        const text = `Ciornă nesalvată ${runda} ${Date.now()}`
        await composerInput(app).fill(text)
        await app.page.waitForTimeout(1500)
        const reincarcariInainte = mainLog(app).split('page reloaded after its process ended').length
        await omoaraPagina(app)
        await asteapta(10_000)
        expect(await app.reataseaza(), 'proba se leagă din nou de pagina reîncărcată').toBe(true)
        await expect.poll(() => studioVizibil(app), { timeout: 30_000 }).toBe(true)
        const o = { inViata: app.isRunning(), casuta: await composerInput(app).inputValue().catch(() => ''), reincarcat: mainLog(app).split('page reloaded after its process ended').length > reincarcariInainte }
        await info.attach(`E-${runda}`, { body: await app.page.screenshot(), contentType: 'image/png' })
        info.annotations.push({ type: 'cutie-E', description: JSON.stringify({ runda, text, ...o }) })
        expect(o.inViata).toBe(true)
        expect(o.casuta).toBe(text)
        expect(o.reincarcat).toBe(true)
        await composerInput(app).fill('')
        // Două morți în zece minute pornesc pagina de oprire la a treia: o repornire între runde o ține deoparte.
        await app.restart()
      })
    }
  } finally { await app.stop() }
})

test('Cutia neagră F · a treia moarte a paginii arată pagina de oprire, iar butonul repornește aplicația', async ({}, info) => {
  test.setTimeout(8 * 60_000)
  const app = await StachetaApp.launch()
  try {
    for (let moarte = 1; moarte <= 3; moarte++) {
      await pas(info, app, `Moartea ${moarte} a paginii`, moarte < 3 ? 'Studio-ul revine' : 'Pagina de oprire, în limba sistemului, cu butonul de repornire', async () => {
        await omoaraPagina(app)
        await asteapta(moarte < 3 ? 20_000 : 10_000)
        // Pagina de oprire nu e documentul Studio: la a treia moarte proba se leagă de orice pagină a aplicației.
        let captura: Buffer | null = null
        for (const termen = Date.now() + 45_000; !captura && Date.now() < termen;) {
          await app.reataseaza(6_000, moarte === 3)
          captura = await app.page.screenshot().catch(() => null)
          if (!captura) await asteapta(1000)
        }
        if (!captura) {
          const tinte = await fetch(`http://127.0.0.1:${app.cdpPort}/json/list`, { signal: AbortSignal.timeout(3000) }).then(r => r.json()).catch(error => String(error))
          info.annotations.push({ type: 'cutie-F-tinte', description: JSON.stringify({ moarte, inViata: app.isRunning(), tinte, jurnal: mainLog(app).slice(-1500) }) })
        }
        expect(captura, 'o captură a ferestrei').not.toBeNull()
        await info.attach(`F-${moarte}`, { body: captura!, contentType: 'image/png' })
        const o = { studio: await studioVizibil(app), inViata: app.isRunning(), text: (await app.page.locator('body').innerText().catch(() => '')).slice(0, 400) }
        info.annotations.push({ type: 'cutie-F', description: JSON.stringify({ moarte, ...o }) })
        expect(o.inViata).toBe(true)
        if (moarte < 3) expect(o.studio).toBe(true)
        else expect(o.studio).toBe(false)
      })
    }
  } finally { await app.stop().catch(() => undefined) }
})
