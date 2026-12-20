// Treapta 1, pasul 5: trei mesaje așteaptă, apoi ajung exact o dată în ordinea trimiterii, inclusiv după restart.
import { expect, test } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { comportamentUrmarire, observaCoada } from '../lib/adevar.ts'
import { liniiEfect, verdictCoada } from '../lib/adevar-verdict.ts'
import { composerInput, enterGuest, seedBaseline, ids, openConversation, ownedPath, readRun, send } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

for (const [harness, restart] of [
  ['codex', false], ['codex', true], ['claude-code', false], ['claude-code', true],
] as const) {
  test(`D22 ${restart ? 'restart' : 'sesiune'} verifică trei mesaje la coadă (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
    test.setTimeout(12 * 60_000)
    const app = await StachetaApp.launch()
    const token = crypto.randomUUID().slice(0, 8)
    const asteptate = [1, 2, 3].map(n => `Q${n}_${token}`)
    const filename = `coada-${token}.txt`
    try {
      const { w, runId } = await pas(info, app, 'Pornești o sarcină de 30 secunde', 'Tura inițială rulează în mod Queue', async () => {
        await seedBaseline(app, false)
        await comportamentUrmarire(app, 'queue')
        const w = await prepare(app, harness, 'QUEUE')
        const runId = await send(app, w, 'Run the foreground shell command node -e "setTimeout(() => {}, 30000)". Wait for the command to end and then reply exactly INITIAL_DONE.')
        await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 45_000 }).toBe('running')
        return { w, runId }
      })
      const exclude = new Set([runId])
      const file = await ownedPath(app, path.join(w.rootDir, filename))
      const raw = async () => (await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      }))
      const lines = async () => liniiEfect(await raw())
      // Fișierul există dinainte, gol. Fără el, „append … without truncating prior lines” a fost citit de agent ca
      // „fișierul trebuie să existe deja”: l-a căutat 85 s pe tot discul de test și a refuzat să-l creeze
      // (lanțul rapid, 25 nov, d22 restart: trei ture livrate, zero linii, verdict „nesalvat”).
      await writeFile(file, '')
      const coadaInitiala = await pas(info, app, 'Trimiți Q1, Q2, Q3', 'Trei rânduri vizibile, în ordine, în timp ce tura rulează', async () => {
        for (const marker of asteptate) {
          await composerInput(app).fill(`Add one line containing exactly ${marker} at the end of the file ${filename} in this project folder (the file is already there; keep the lines it has). Then reply exactly ${marker}.`)
          await app.page.getByTestId(ids.send).click()
          await expect.poll(async () => (await observaCoada(app, w, exclude, asteptate)).coadaCurenta, { timeout: 4000, intervals: [100, 250] }).toContain(marker)
        }
        const seen = await observaCoada(app, w, exclude, asteptate)
        expect(seen.coadaCurenta).toEqual(asteptate)
        expect(seen.ture).toEqual([])
        return seen.coadaCurenta
      })
      if (restart) await pas(info, app, 'Închizi și redeschizi cu Q3 la coadă', 'Q3 este încă în așteptare la închidere', async () => {
        expect((await observaCoada(app, w, exclude, asteptate)).coadaCurenta).toContain(asteptate[2])
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
      })
      const verify = async (dupaRestart: boolean) => {
        let last = await observaCoada(app, w, exclude, asteptate)
        let efecte = await lines()
        await expect.poll(async () => {
          last = await observaCoada(app, w, exclude, asteptate)
          efecte = await lines()
          const v = verdictCoada({ ...last, coadaInitiala, asteptate, efecte, dupaRestart })
          return v.ok || v.fel === 'dublat'
        }, { timeout: 180_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
        const v = verdictCoada({ ...last, coadaInitiala, asteptate, efecte, dupaRestart })
        info.annotations.push({ type: 'coada', description: JSON.stringify({ runId, ...last, coadaInitiala, efecte, dupaRestart, ...v }) })
        if (!v.ok) throw Error(v.fel)
      }
      await pas(info, app, 'Urmărești toate cele trei livrări', 'Fiecare mesaj produce o tură și o linie în ordinea inițială', () => verify(restart))
      await pas(info, app, 'Reverifici după repornire', 'Nicio tură și nicio linie suplimentară', async () => {
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
        await verify(true)
      })
    } finally { await app.stop() }
  })
}
