// Proba 1b care strică intenționat: ce ai scris în căsuță și n-ai trimis, la o oprire bruscă.
// Scrii un text, aplicația e omorâtă după 3, 5 și 8 secunde (SABOTAJ_CIORNA_MS), apoi pornită din nou.
// Pentru fiecare rundă se notează: ce a trimis aplicația spre salvare (fiecare cerere către studio-ui-state, cu
// ora, corpul și răspunsul), ce era pe disc în clipa opririi (toate fișierele studio-ui-state.json ale proiectelor)
// și ce e în căsuță după repornire. Căsuța NU se golește între runde. Nu consumă nicio tură de agent.
//   SABOTAJ_CIORNA_MS=3000,5000,8000   după câte milisecunde de la scriere moare aplicația
import { expect, test } from '@playwright/test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { composerInput, enterGuest, openConversation } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'

const INTARZIERI = (getEnvironment().SABOTAJ_CIORNA_MS || '3000,5000,8000').split(',').map(text => Number(text.trim())).filter(ms => Number.isFinite(ms) && ms >= 0)

type Cerere = { laMs: number; metoda: string; ruta: string; conversationId: unknown; body: unknown; updatedAt: unknown; alteChei: string[]; status: number | null }

/** Toate fișierele studio-ui-state.json ale proiectelor din profil, cu ciornele lor și ora ultimei scrieri. */
function stareaPeDisc(profileRoot: string): Record<string, unknown>[] {
  const baza = path.join(profileRoot, 'live', 'projects', 'local-dev')
  if (!existsSync(baza)) return []
  return readdirSync(baza, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap((entry): Record<string, unknown>[] => {
    const file = path.join(baza, entry.name, '.creator', 'studio-ui-state.json')
    if (!existsSync(file)) return []
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/u, '')) as { composerDrafts?: unknown; composerDraftClearedAt?: unknown; updatedAt?: unknown }
      return [{ fisier: path.relative(profileRoot, file), modificat: statSync(file).mtime.toISOString(), composerDrafts: doc.composerDrafts ?? null, composerDraftClearedAt: doc.composerDraftClearedAt ?? null, updatedAt: doc.updatedAt ?? null }]
    } catch (cause) { return [{ fisier: path.relative(profileRoot, file), modificat: statSync(file).mtime.toISOString(), necitibil: String(cause).slice(0, 120) }] }
  })
}

test('Sabotaj 1b — ce ai scris și n-ai trimis, la o oprire bruscă după 3, 5 și 8 secunde', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S1B')
  const rezultate: Record<string, unknown>[] = []
  try {
    await pas(info, app, 'Ai un proiect cu o conversație deschisă', 'Căsuța e goală și gata de scris', async () => {
      await a.proiect({ 'README.md': '# Proiect de proba\n' })
      await expect(composerInput(app)).toBeVisible()
    })
    for (const [index, dupaMs] of INTARZIERI.entries()) {
      const runda = index + 1
      const text = `Ciorna rundei ${runda} la ${dupaMs} ms ${a.stamp}`
      await pas(info, app, `Runda ${runda}: scrii, aștepți ${dupaMs / 1000} s, aplicația moare, o repornești`, 'Ce ai scris e în căsuță după repornire', async () => {
        const cereri: Cerere[] = []
        const start = Date.now()
        const peCerere = (request: import('@playwright/test').Request) => {
          if (!/studio-ui-state/u.test(request.url()) || request.method() === 'GET') return
          let corp: Record<string, any> = {}
          try { corp = JSON.parse(request.postData() ?? '{}') } catch { /* corp care nu e JSON */ }
          const cerere: Cerere = { laMs: Date.now() - start, metoda: request.method(), ruta: request.url().replace(/^.*\/api\//u, '/api/'), conversationId: corp.conversationId ?? null, body: corp.composerDraft?.body ?? null, updatedAt: corp.composerDraft?.updatedAt ?? null, alteChei: Object.keys(corp).filter(key => key !== 'conversationId' && key !== 'composerDraft'), status: null }
          cereri.push(cerere)
          void request.response().then(response => { cerere.status = response?.status() ?? null }, () => undefined)
        }
        app.page.on('request', peCerere)
        const inainteDeScris = await a.casuta()
        // Ca omul: tastă cu tastă, peste ce era deja în căsuță.
        await composerInput(app).click()
        await app.page.keyboard.press('Control+a')
        await composerInput(app).pressSequentially(text, { delay: 15 })
        const scrisLaMs = Date.now() - start
        await app.page.waitForTimeout(dupaMs)
        const peDiscInainteDeOprire = stareaPeDisc(app.profileRoot)
        const inCasutaInainteDeOprire = await a.casuta()
        const opritLaMs = Date.now() - start
        await app.omoara()
        const peDiscDupaOprire = stareaPeDisc(app.profileRoot)
        await app.restart(); await enterGuest(app); await openConversation(app, a.w)
        // Căsuța își primește ciorna la câteva clipe după deschidere.
        let dupa = ''
        await expect.poll(async () => (dupa = await a.casuta()) === text, { timeout: 15_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
        const are = (stari: ReturnType<typeof stareaPeDisc>) => stari.some(stare => JSON.stringify((stare as { composerDrafts?: unknown }).composerDrafts ?? '').includes(text))
        const rezultat = {
          runda, dupaMs, text, inainteDeScris, scrisLaMs, opritLaMs, inCasutaInainteDeOprire,
          cereriSpreSalvare: cereri, cereriCuTextul: cereri.filter(c => String(c.body ?? '').includes(text)).length,
          peDiscInainteDeOprire, textPeDiscInainteDeOprire: are(peDiscInainteDeOprire),
          peDiscDupaOprire, textPeDiscDupaOprire: are(peDiscDupaOprire),
          inCasutaDupaRepornire: dupa, supravietuit: dupa === text,
          peDiscDupaRepornire: stareaPeDisc(app.profileRoot),
        }
        rezultate.push(rezultat)
        info.annotations.push({ type: 'ciorna-la-oprire', description: JSON.stringify(rezultat) })
        if (dupa !== text) throw new Error(`ciorna-pierduta · oprire la ${dupaMs} ms după scriere · în căsuță după repornire: „${dupa}” · cereri spre salvare cu textul: ${rezultat.cereriCuTextul} · pe disc înainte de oprire: ${rezultat.textPeDiscInainteDeOprire ? 'da' : 'nu'}`)
      }).catch(() => undefined)
    }
    const pierdute = rezultate.filter(r => !r.supravietuit).map(r => r.dupaMs)
    info.annotations.push({ type: 'ciorna-rezumat', description: JSON.stringify({ intarzieri: INTARZIERI, pierdute, supravietuite: rezultate.filter(r => r.supravietuit).map(r => r.dupaMs) }) })
    expect(pierdute, 'ce ai scris și n-ai trimis supraviețuiește unei opriri bruște la aceste întârzieri').toEqual([])
  } finally { await app.stop().catch(() => undefined) }
})
