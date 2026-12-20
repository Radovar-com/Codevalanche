// Treapta 1, „mesajul ajunge o singură dată” și „opresc” (P11, P14; 28 nov 2026): aceeași apăsare de două ori are un singur efect.
//   G · Stop apăsat de două ori: rularea se oprește o dată, un singur rând oprit, nicio eroare pe ecran.
//   H · Stop cu un mesaj la coadă, apoi încă o apăsare întârziată: prima rulare e oprită, iar Stop ține și coada (regula
//       B10, aleasă de Coordonator pe 28 nov: omul a apăsat Stop dintr-un motiv). Mesajul din coadă stă „Paused”, nu
//       pornește singur; Retry îl pornește o singură dată și merge până la capăt. Întrebare pentru Maintainer joi: vrea ca
//       mesajul din coadă să plece singur după Stop?
//   I · Trimite apăsat de două ori și Enter urmat de clic: un singur mesaj, o singură rulare, căsuța goală; același text,
//       trimis din nou după ce rularea s-a terminat, e un mesaj nou cu o rulare nouă.
import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { buleCu, comportamentUrmarire, observaCoada, trimiteSiObserva } from '../lib/adevar.ts'
import { composerInput, history, ids, readRun, seedBaseline, send, type BaselineProject } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

const LUNG = 'Run the foreground shell command node -e "setTimeout(() => {}, 90000)". Wait for the command to end and then reply exactly LONG_DONE.'
const TERMINAT = /^(finished|failed|cancelled|interrupted)$/u
const stare = async (app: StachetaApp, runId: string) => String((await readRun(app, runId)).state?.status ?? '')
const alerte = async (app: StachetaApp) => (await app.page.locator('[role="alert"]').filter({ visible: true }).allInnerTexts().catch(() => [] as string[]))
  .map(text => text.trim()).filter(Boolean)
const tureNoi = async (app: StachetaApp, w: BaselineProject, inainte: Set<string>) => (await history(app, w)).filter(row => !inainte.has(row.runId))

for (const harness of ['codex', 'claude-code'] as const) {
  const nume = harness === 'codex' ? 'Codex' : 'Claude'

  test(`D41 G Stop apăsat de două ori (${nume})`, async ({}, info) => {
    test.setTimeout(8 * 60_000)
    const app = await StachetaApp.launch()
    try {
      const { w, runId, inainte } = await pas(info, app, 'Pornești o rulare lungă', 'Rularea e în lucru', async () => {
        await seedBaseline(app, false)
        const w = await prepare(app, harness, 'STOP2')
        const inainte = new Set((await history(app, w)).map(row => row.runId))
        const runId = await send(app, w, LUNG)
        await expect.poll(() => stare(app, runId), { timeout: 60_000 }).toBe('running')
        return { w, runId, inainte }
      })
      await pas(info, app, 'Apeși Stop de două ori la rând', 'O singură oprire, un singur rând oprit, nicio eroare', async () => {
        await app.page.getByTestId(ids.stop).first().dblclick()
        await expect.poll(() => stare(app, runId), { timeout: 30_000, intervals: [250, 500] }).toMatch(TERMINAT)
        await app.page.waitForTimeout(3000)
        const ture = await tureNoi(app, w, inainte)
        const oprite = ture.filter(row => /cancel/u.test(String((row as { status?: unknown }).status ?? '')))
        const o = { stare: await stare(app, runId), ture: ture.map(row => row.runId), oprite: oprite.length, alerte: await alerte(app) }
        info.annotations.push({ type: 'stop-dublu', description: JSON.stringify({ runId, ...o }) })
        expect(o.stare).toBe('cancelled')
        expect(o.ture).toEqual([runId])
        expect(o.alerte).toEqual([])
      })
    } finally { await app.stop() }
  })

  test(`D41 H Stop cu un mesaj la coadă și o a doua apăsare întârziată (${nume})`, async ({}, info) => {
    test.setTimeout(10 * 60_000)
    const app = await StachetaApp.launch()
    const marker = `QSTOP_${crypto.randomUUID().slice(0, 8)}`
    try {
      const { w, runId } = await pas(info, app, 'Pornești o rulare lungă și pui un mesaj la coadă', 'Mesajul așteaptă la coadă', async () => {
        await seedBaseline(app, false)
        await comportamentUrmarire(app, 'queue')
        const w = await prepare(app, harness, 'STOPQ')
        const runId = await send(app, w, LUNG)
        await expect.poll(() => stare(app, runId), { timeout: 60_000 }).toBe('running')
        await composerInput(app).fill(`Reply exactly ${marker}. Nothing else.`)
        await app.page.getByTestId(ids.send).click()
        await expect.poll(async () => (await observaCoada(app, w, new Set([runId]), [marker])).coadaCurenta, { timeout: 5000, intervals: [100, 250] }).toContain(marker)
        return { w, runId }
      })
      const intarziat = await pas(info, app, 'Apeși Stop, apoi încă o dată după 200 ms', 'Prima rulare e oprită; mesajul din coadă stă oprit (Paused), nu pornește singur', async () => {
        const stop = app.page.getByTestId(ids.stop).first()
        await stop.click()
        await app.page.waitForTimeout(200)
        await stop.click({ timeout: 2000 }).catch(() => undefined)   // butonul poate fi deja ascuns: apăsarea nu mai ajunge nicăieri
        await expect.poll(() => stare(app, runId), { timeout: 30_000, intervals: [250, 500] }).toMatch(TERMINAT)
        const bula = app.page.getByTestId('codevalanche-queued-message').filter({ hasText: marker })
        await expect(bula).toHaveAttribute('data-mid-run-phase', 'held', { timeout: 15_000 })
        await app.page.waitForTimeout(5000)
        const o = { primaStare: await stare(app, runId), ture: (await tureNoi(app, w, new Set([runId]))).length, faza: await bula.getAttribute('data-mid-run-phase'), alerte: await alerte(app) }
        info.annotations.push({ type: 'stop-coada-oprita', description: JSON.stringify({ runId, ...o }) })
        expect(o.primaStare).toBe('cancelled')
        expect(o.ture).toBe(0)
        expect(o.faza).toBe('held')
        expect(o.alerte).toEqual([])
        return bula
      })
      await pas(info, app, 'Apeși Retry pe mesajul din coadă', 'Mesajul pornește o singură dată și se termină', async () => {
        await intarziat.getByTestId('codevalanche-mid-run-message-action').click()
        let urmatoare: string[] = []
        await expect.poll(async () => {
          urmatoare = (await tureNoi(app, w, new Set([runId]))).map(row => row.runId)
          return urmatoare.length
        }, { timeout: 60_000, intervals: [250, 500] }).toBeGreaterThanOrEqual(1)
        const runQ = urmatoare[0]!
        await expect.poll(() => stare(app, runQ), { timeout: 180_000, intervals: [500, 1000] }).toMatch(TERMINAT)
        const o = { primaStare: await stare(app, runId), coada: urmatoare, stareCoada: await stare(app, runQ), raspuns: await app.page.getByText(marker).count(), alerte: await alerte(app) }
        await app.page.waitForTimeout(3000)
        o.coada = (await tureNoi(app, w, new Set([runId]))).map(row => row.runId)
        info.annotations.push({ type: 'stop-coada-retry', description: JSON.stringify({ runId, ...o }) })
        expect(o.primaStare).toBe('cancelled')
        expect(o.coada).toHaveLength(1)
        expect(o.stareCoada).toBe('finished')
        expect(o.alerte).toEqual([])
      })
    } finally { await app.stop() }
  })

  test(`D41 I Trimite apăsat de două ori, apoi același text din nou (${nume})`, async ({}, info) => {
    test.setTimeout(10 * 60_000)
    const app = await StachetaApp.launch()
    try {
      const w = await pas(info, app, 'Deschizi conversația', 'Modelul și permisiunea sunt selectate', async () => {
        await seedBaseline(app, false)
        return prepare(app, harness, 'SEND2')
      })
      const runs: string[] = []
      for (const fel of ['dublu-click', 'enter-click'] as const) {
        const marker = `TWICE_${fel}_${crypto.randomUUID().slice(0, 8)}`
        const text = `Reply exactly ${marker}. Nothing else.`
        await pas(info, app, `Trimiți prin ${fel}`, 'Un singur mesaj, o singură rulare, căsuța goală', async () => {
          const rezultat = await trimiteSiObserva(app, w, text, 45_000, fel)
          const o = { ...rezultat.observatie, runId: rezultat.runId }
          info.annotations.push({ type: 'trimite-dublu', description: JSON.stringify({ fel, ...o }) })
          expect(o.agent.tureNoi).toBe(1)
          expect(o.ecran.bule).toBe(1)
          expect(o.ecran.casuta).toBe('')
          runs.push(rezultat.runId!)
          await expect.poll(() => stare(app, rezultat.runId!), { timeout: 180_000, intervals: [500, 1000] }).toMatch(TERMINAT)
        })
      }
      await pas(info, app, 'Trimiți din nou același text după ce rularea s-a terminat', 'Mesaj nou, rulare nouă', async () => {
        const marker = `AGAIN_${crypto.randomUUID().slice(0, 8)}`
        const text = `Reply exactly ${marker}. Nothing else.`
        const prima = await trimiteSiObserva(app, w, text, 45_000, 'click')
        await expect.poll(() => stare(app, prima.runId!), { timeout: 180_000, intervals: [500, 1000] }).toMatch(TERMINAT)
        const a_doua = await trimiteSiObserva(app, w, text, 45_000, 'click')
        const o = { prima: prima.runId, aDoua: a_doua.runId, bule: await buleCu(app, text).count() }
        info.annotations.push({ type: 'trimite-iar', description: JSON.stringify(o) })
        expect(o.aDoua).toBeTruthy()
        expect(o.aDoua).not.toBe(o.prima)
        expect(o.bule).toBe(2)
      })
    } finally { await app.stop() }
  })
}
