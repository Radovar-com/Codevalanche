import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { seedBaseline } from '../lib/user-journeys.ts'
import { NECUNOSCUT, verdictObservare, type RaspunsObservare } from '../lib/poarta-actualizare.ts'
import { pas } from './pas.ts'

// Drumul 40: aplicația de pe care pleci la o actualizare știe să spună „ce mai rulează”.
// Treapta 1, pasul „închid și revin, totul e la loc”. În 1.1.74 și 1.1.75 primul pas al butonului
// „Restart to update” răspundea mereu `update_activity_unavailable`, iar repornirea și instalarea
// la închidere erau refuzate de fiecare dată. Drumul face exact acel prim pas, prin puntea ferestrei.
// Nu cere o actualizare descărcată și nu pornește nimic.
// Pe o copie 1.1.75 acest drum TREBUIE să iasă roșu („nu-stie”); dacă iese verde, drumul nu vede.
test('Drum 40 — poarta de actualizare e legată', async ({}, info) => {
  test.setTimeout(5 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => seedBaseline(app, false))
    const versiune = process.env.STACHETA_VERSIUNE ?? '0.0.0'
    const citit = await pas(info, app, 'Faci primul pas din „Restart to update”', 'Aplicația răspunde ce mai rulează', async () => {
      // Fereastra își publică lucrul în curs la câteva clipe după pornire; până atunci aplicația are voie
      // să spună „nu știu”. Se întreabă din nou cel mult 45 de secunde; un „nu știu” care rămâne e defectul.
      const termen = Date.now() + 45_000
      let raspuns: RaspunsObservare = null
      let incercari = 0
      while (true) {
        incercari++
        raspuns = await app.page.evaluate(async cerut => {
          type Punte = { codevalancheDesktop?: { updates?: { observeRestart?: (version: string, rollback: boolean) => Promise<unknown> } } }
          const observa = (window as unknown as Punte).codevalancheDesktop?.updates?.observeRestart
          if (typeof observa !== 'function') return { eroare: 'window.codevalancheDesktop.updates.observeRestart lipsește' }
          try { return await observa(cerut, false) as { ok?: unknown; error?: unknown; observation?: unknown } | null }
          catch (cauza) { return { eroare: String(cauza instanceof Error ? cauza.message : cauza).slice(0, 200) } }
        }, versiune)
        const inca = raspuns && typeof raspuns === 'object' && !('eroare' in raspuns) && raspuns.ok !== true && raspuns.error === NECUNOSCUT
        if (!inca || Date.now() >= termen) break
        await app.page.waitForTimeout(1500)
      }
      return { inRaport: true, incercari, raspuns }
    })
    await pas(info, app, 'Repornirea pentru actualizare nu e refuzată din start', 'Aplicația știe ce mai rulează: nimic sau ceva, niciodată „nu știu”', async () => {
      const verdict = verdictObservare(citit.raspuns)
      expect(verdict.ok, `${verdict.fel}: ${verdict.descriere} (după ${citit.incercari} întrebări)`).toBe(true)
      return { inRaport: true, ...verdict }
    })
  } finally { await app.stop() }
})
