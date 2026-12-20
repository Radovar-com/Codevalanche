// Treapta 1, „mesajul ajunge o singură dată” (P11, P14; 28 nov 2026): cele două locuri în care id-ul unei trimiteri,
// născut o singură dată lângă cuvintele din căsuță, se poate strica.
//   A · Trimite apăsat cât dictarea e pornită: un singur mesaj, o singură rulare; cuvintele trimise nu se întorc în căsuță.
//   B · Dictezi, oprești dictarea, trimiți: cuvintele dictate ajung o singură dată, într-un singur mesaj.
//   C · Cererea de trimitere nu ajunge la motor (drumul fereastră → motor cade o dată): cuvintele rămân ale omului,
//       iar retrimiterea dă un singur mesaj și o singură rulare.
//   D · Cererea ajunge la motor, dar răspunsul ei se pierde: orice ar face omul după aceea (nimic sau încă un Trimite),
//       mesajul există o singură dată și are o singură rulare.
// Fără microfon real și fără motor de vorbire: microfonul e un sunet sintetic pus în pagină, iar ruta de transcriere
// (`/api/codevalanche-desktop/voice/transcribe`) e răspunsă de probă. Nimic nu pleacă de pe calculator pentru voce.
//   D42_AGENTI=codex            doar un agent (implicit: codex și claude-code)
import { expect, test, type Route } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { buleCu } from '../lib/adevar.ts'
import { composerInput, history, ids, readRun, seedBaseline, type BaselineProject } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

const TERMINAT = /^(finished|failed|cancelled|interrupted)$/u
const RUTA_VOCE = '/api/codevalanche-desktop/voice/transcribe'
const RUTA_TRIMITERE = '/api/codevalanche-desktop/agent/runs'
const TERMEN_RASPUNS_PIERDUT = 240_000
const AGENTI = (getEnvironment().D42_AGENTI || 'codex,claude-code').split(',').map(text => text.trim()).filter(Boolean) as ('codex' | 'claude-code')[]

const stare = async (app: StachetaApp, runId: string) => String((await readRun(app, runId)).state?.status ?? '')
const tureNoi = async (app: StachetaApp, w: BaselineProject, inainte: Set<string>) => (await history(app, w)).filter(row => !inainte.has(row.runId)).map(row => row.runId)
const casuta = async (app: StachetaApp) => composerInput(app).inputValue().catch(() => '')
const alerte = async (app: StachetaApp) => (await app.page.locator('[role="alert"]').filter({ visible: true }).allInnerTexts().catch(() => [] as string[]))
  .map(text => text.trim()).filter(Boolean)
const cod = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`
const deCateOri = (text: string, bucata: string) => text.split(bucata).length - 1

/** Ce vede omul și ce are motorul despre un text trimis, acum. */
async function observa(app: StachetaApp, w: BaselineProject, inainte: Set<string>, text: string) {
  return { ture: await tureNoi(app, w, inainte), bule: await buleCu(app, text).count(), casuta: await casuta(app), alerte: await alerte(app) }
}

/** Așteaptă să se așeze: o rulare cu bula ei, sau mai mult de o rulare. Întoarce ultima observație, oricum ar fi. */
async function asezat(app: StachetaApp, w: BaselineProject, inainte: Set<string>, text: string, ms = 45_000) {
  let ultima = await observa(app, w, inainte, text)
  await expect.poll(async () => {
    ultima = await observa(app, w, inainte, text)
    return ultima.ture.length > 1 || (ultima.ture.length === 1 && ultima.bule >= 1)
  }, { timeout: ms, intervals: [250, 500, 1000] }).toBe(true).catch(() => undefined)
  return ultima
}

/** După ce rularea s-a terminat și au mai trecut 5 s: nimic nu a apărut a doua oară. */
async function laFinal(app: StachetaApp, w: BaselineProject, inainte: Set<string>, text: string) {
  const ture = await tureNoi(app, w, inainte)
  for (const runId of ture) await expect.poll(() => stare(app, runId), { timeout: 180_000, intervals: [500, 1000] }).toMatch(TERMINAT)
  await app.page.waitForTimeout(5000)
  return observa(app, w, inainte, text)
}

/**
 * Microfon și transcriere de probă. Microfonul: un ton modulat, făcut în pagină, în locul lui `getUserMedia`.
 * Transcrierea: întrebarea „există motor?” primește „da, pe acest calculator”, iar fiecare bucată trimisă primește
 * cuvintele date de `cuvinte()`. Se pune înainte de deschiderea conversației, ca butonul de microfon să afle la
 * încărcare că are motor.
 */
async function voceDeProba(app: StachetaApp, cuvinte: () => string) {
  const cereri = { intrebari: 0, bucati: 0 }
  await app.page.route(url => url.pathname === RUTA_VOCE, async (route: Route) => {
    if (route.request().method() === 'GET') {
      cereri.intrebari += 1
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, available: true, engine: 'local', label: 'Proba', destination: 'local' }) })
    }
    cereri.bucati += 1
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, text: cuvinte(), detectedLanguage: 'en', detectedLanguageConfidence: 1, engine: 'local' }) })
  })
  const microfon = () => {
    const media = navigator.mediaDevices as MediaDevices & { __proba?: boolean }
    if (!media || media.__proba) return
    media.getUserMedia = async () => {
      const ctx = new AudioContext()
      const ton = ctx.createOscillator(); ton.frequency.value = 180
      const tarie = ctx.createGain(); tarie.gain.value = 0.4
      const unda = ctx.createOscillator(); unda.frequency.value = 3
      const adancime = ctx.createGain(); adancime.gain.value = 0.3
      unda.connect(adancime); adancime.connect(tarie.gain)
      const iesire = ctx.createMediaStreamDestination()
      ton.connect(tarie); tarie.connect(iesire)
      ton.start(); unda.start()
      await ctx.resume().catch(() => undefined)
      return iesire.stream
    }
    media.enumerateDevices = async () => [{ deviceId: 'proba', kind: 'audioinput', label: 'Microfon de proba', groupId: 'proba', toJSON() { return this } } as MediaDeviceInfo]
    media.__proba = true
  }
  await app.page.addInitScript(microfon)
  await app.page.evaluate(microfon)
  return cereri
}

const butonMicrofon = (app: StachetaApp) => app.page.getByTestId('composer-voice-record').first()
const fazaVoce = async (app: StachetaApp) => (await butonMicrofon(app).getAttribute('data-voice-phase').catch(() => null)) ?? 'lipsa'

/** Apasă microfonul și așteaptă „înregistrează”. Dacă nu pornește, spune de ce: e o probă care nu a avut ce proba, nu un defect al trimiterii. */
async function pornesteDictarea(app: StachetaApp, info: import('@playwright/test').TestInfo) {
  await butonMicrofon(app).click()
  const pornit = await expect.poll(() => fazaVoce(app), { timeout: 30_000, intervals: [200, 500] }).toBe('recording').then(() => true, () => false)
  if (pornit) return
  const motiv = {
    faza: await fazaVoce(app),
    dezactivat: await butonMicrofon(app).getAttribute('data-voice-disabled-reason').catch(() => null),
    refuz: await app.page.getByTestId('composer-voice-refusal').innerText().catch(() => null),
  }
  info.annotations.push({ type: 'dictare-nepornita', description: JSON.stringify(motiv) })
  throw new Error(`al probei: dictarea de probă nu a pornit · ${JSON.stringify(motiv)}`)
}

for (const harness of AGENTI) {
  const nume = harness === 'codex' ? 'Codex' : 'Claude'

  test(`D42 A Trimite apăsat cât dictarea e pornită (${nume})`, async ({}, info) => {
    test.setTimeout(10 * 60_000)
    const app = await StachetaApp.launch()
    const marker = cod('DICTSEND')
    const text = `Reply exactly ${marker}. Nothing else.`
    try {
      const { w, inainte, voce } = await pas(info, app, 'Deschizi conversația, cu microfonul de probă', 'Căsuța e gata, butonul de microfon are motor', async () => {
        const voce = await voceDeProba(app, () => 'and thank you')
        await seedBaseline(app, false)
        const w = await prepare(app, harness, 'DICT1')
        return { w, voce, inainte: new Set((await history(app, w)).map(row => row.runId)) }
      })
      await pas(info, app, 'Scrii mesajul, pornești dictarea și apeși Trimite cât încă ascultă', 'Un singur mesaj și o singură rulare; cuvintele trimise nu se întorc în căsuță', async () => {
        await composerInput(app).fill(text)
        await pornesteDictarea(app, info)
        await app.page.waitForTimeout(1500)
        const trimite = app.page.getByTestId(ids.send).first()
        const cuButon = await trimite.isVisible().catch(() => false)
        if (cuButon) await trimite.click()
        else await composerInput(app).press('Enter')
        const dupa = await asezat(app, w, inainte, marker)
        const final = await laFinal(app, w, inainte, marker)
        const o = { trimisCu: cuButon ? 'buton' : 'Enter', dupa, final, fazaLaFinal: await fazaVoce(app), voce }
        info.annotations.push({ type: 'trimite-cu-dictare', description: JSON.stringify(o) })
        expect(final.ture, 'o singură rulare').toHaveLength(1)
        expect(final.bule, 'un singur mesaj pe ecran').toBe(1)
        expect(final.casuta.includes(marker), 'cuvintele trimise nu se întorc în căsuță').toBe(false)
      })
    } finally { await app.stop() }
  })

  test(`D42 B Dictezi, oprești dictarea, trimiți (${nume})`, async ({}, info) => {
    test.setTimeout(10 * 60_000)
    const app = await StachetaApp.launch()
    const dictat = cod('SPOKEN')
    try {
      const { w, inainte, voce } = await pas(info, app, 'Deschizi conversația, cu microfonul de probă', 'Căsuța e gata, butonul de microfon are motor', async () => {
        const voce = await voceDeProba(app, () => `Reply exactly ${dictat}`)
        await seedBaseline(app, false)
        const w = await prepare(app, harness, 'DICT2')
        return { w, voce, inainte: new Set((await history(app, w)).map(row => row.runId)) }
      })
      await pas(info, app, 'Dictezi o frază și oprești dictarea', 'Fraza dictată e în căsuță, o singură dată', async () => {
        await pornesteDictarea(app, info)
        await app.page.waitForTimeout(2500)
        await butonMicrofon(app).click()
        await expect.poll(() => casuta(app), { timeout: 30_000, intervals: [250, 500] }).toContain(dictat)
        await expect.poll(() => fazaVoce(app), { timeout: 30_000, intervals: [250, 500] }).not.toMatch(/^(recording|transcribing|opening)$/u)
        const inCasuta = await casuta(app)
        info.annotations.push({ type: 'dictat-in-casuta', description: JSON.stringify({ inCasuta, voce }) })
        expect(deCateOri(inCasuta, dictat), 'fraza dictată apare o dată în căsuță').toBe(1)
      })
      await pas(info, app, 'Apeși Trimite', 'Un singur mesaj cu fraza dictată o singură dată, o singură rulare, căsuța goală', async () => {
        await app.page.getByTestId(ids.send).first().click()
        const dupa = await asezat(app, w, inainte, dictat)
        const final = await laFinal(app, w, inainte, dictat)
        const bula = final.bule > 0 ? await buleCu(app, dictat).first().innerText().catch(() => '') : ''
        const o = { dupa, final, bula }
        info.annotations.push({ type: 'trimite-dupa-dictare', description: JSON.stringify(o) })
        expect(final.ture, 'o singură rulare').toHaveLength(1)
        expect(final.bule, 'un singur mesaj pe ecran').toBe(1)
        expect(deCateOri(bula, dictat), 'fraza dictată apare o dată în mesaj').toBe(1)
        expect(final.casuta.includes(dictat), 'căsuța nu mai ține fraza trimisă').toBe(false)
      })
    } finally { await app.stop() }
  })

  for (const fel of ['nu-ajunge', 'raspuns-pierdut'] as const) {
    const litera = fel === 'nu-ajunge' ? 'C' : 'D'
    const titlu = fel === 'nu-ajunge' ? 'Cererea de trimitere nu ajunge la motor, apoi retrimiți' : 'Cererea ajunge la motor, dar răspunsul ei se pierde'

    test(`D42 ${litera} ${titlu} (${nume})`, async ({}, info) => {
      test.setTimeout(12 * 60_000)
      const app = await StachetaApp.launch()
      const marker = cod(fel === 'nu-ajunge' ? 'LOSTSEND' : 'LOSTREPLY')
      const text = `Reply exactly ${marker}. Nothing else.`
      const drum = { cazute: 0, intrerupte: 0, trecute: 0 }
      try {
        const { w, inainte } = await pas(info, app, 'Deschizi conversația', 'Modelul și permisiunea sunt selectate', async () => {
          await seedBaseline(app, false)
          const w = await prepare(app, harness, fel === 'nu-ajunge' ? 'LOST1' : 'LOST2')
          return { w, inainte: new Set((await history(app, w)).map(row => row.runId)) }
        })
        const primaRulare = await pas(info, app, 'Trimiți, iar drumul dintre fereastră și motor cade o dată', 'Omul nu rămâne cu un mesaj pierdut: ori cuvintele sunt în căsuță, ori mesajul e pe ecran', async () => {
          // Doar prima cerere de pornire a unei rulări cade; tot restul trece neatins.
          await app.page.route(url => url.pathname === RUTA_TRIMITERE, async (route: Route) => {
            if (route.request().method() !== 'POST') return route.fallback()
            if (drum.cazute > 0) { drum.trecute += 1; return route.fallback() }
            drum.cazute += 1
            // „răspuns pierdut”: motorul primește cererea și lucrează; fereastra nu mai află răspunsul.
            if (fel === 'raspuns-pierdut') await route.fetch({ timeout: TERMEN_RASPUNS_PIERDUT }).catch(() => undefined)
            await route.abort('connectionfailed')
            drum.intrerupte += 1
          })
          await composerInput(app).fill(text)
          await app.page.getByTestId(ids.send).first().click()
          await expect.poll(() => drum.cazute, { timeout: 30_000 }).toBe(1)
          await expect.poll(() => drum.intrerupte, {
            timeout: fel === 'raspuns-pierdut' ? TERMEN_RASPUNS_PIERDUT + 5_000 : 30_000,
          }).toBe(1)
          // Timp ca ecranul să-și spună părerea: eroare, cuvinte înapoi, sau împăcare cu motorul.
          await app.page.waitForTimeout(fel === 'raspuns-pierdut' ? 15_000 : 8000)
          const o = await observa(app, w, inainte, marker)
          info.annotations.push({ type: 'dupa-cadere', description: JSON.stringify({ fel, ...o, drum }) })
          if (fel === 'nu-ajunge') expect(o.ture, 'motorul nu a primit nimic').toHaveLength(0)
          else expect(o.ture, 'răspunsul este pierdut după ce motorul a primit prima trimitere').toHaveLength(1)
          expect(o.casuta.includes(marker) || o.bule >= 1, 'cuvintele nu s-au pierdut').toBe(true)
          return o.ture[0]
        })
        await pas(info, app, 'Faci ce ar face omul: dacă mesajul e încă în căsuță, apeși Trimite din nou', 'Un singur mesaj, o singură rulare, căsuța goală', async () => {
          const inCasuta = (await casuta(app)).includes(marker)
          const pornit = (await tureNoi(app, w, inainte)).length > 0
          let gest = 'nimic'
          if (inCasuta) { gest = 'Trimite din nou'; await app.page.getByTestId(ids.send).first().click() }
          else if (!pornit) { gest = 'rescris și trimis'; await composerInput(app).fill(text); await app.page.getByTestId(ids.send).first().click() }
          const dupa = await asezat(app, w, inainte, marker, 60_000)
          const final = await laFinal(app, w, inainte, marker)
          const stari = await Promise.all(final.ture.map(runId => stare(app, runId)))
          info.annotations.push({ type: 'dupa-retrimitere', description: JSON.stringify({ fel, gest, dupa, final, stari, drum }) })
          expect(final.ture, 'o singură rulare pentru acest mesaj').toHaveLength(1)
          if (primaRulare) expect(final.ture, 'rularea confirmată înainte de retrimitere rămâne aceeași').toEqual([primaRulare])
          expect(final.bule, 'mesajul apare o singură dată').toBe(1)
          expect(final.casuta.includes(marker), 'căsuța nu mai ține mesajul trimis').toBe(false)
        })
      } finally { await app.stop() }
    })
  }
}
