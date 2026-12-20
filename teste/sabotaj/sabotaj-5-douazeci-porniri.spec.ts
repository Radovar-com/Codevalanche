// Linia de sosire a fundației, criteriul 2 (28 nov 2026): 20 de porniri la rând ale aceleiași copii, pe același profil.
// Fiecare pornire: timpul până la ecranul de lucru (pulsul aplicației, din clipa pornirii procesului), apoi 11 s de
// așteptare ca paznicul paginii (10 s) să apuce să scrie `studio document silent` dacă documentul nu rulează.
// Verde = 20 din 20 sub 15 s, niciun document mut, nicio eroare de pagină. Cifrele ies în adnotarea `porniri`.
// Ce NU acoperă: instalatorul (proba 1) și datele lăsate de o versiune veche (proba 2).
import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { verdictPorniri, type Pornire } from './verdict.ts'

const PORNIRI = 20
const jurnal = (app: StachetaApp) => path.join(app.profileRoot, 'live', 'logs', 'main.log')
const citeste = (fisier: string) => { try { return existsSync(fisier) ? readFileSync(fisier, 'utf8') : '' } catch { return '' } }

test('Sabotaj 5 — 20 de porniri la rând: fiecare sub 15 s, zero ferestre negre (Claude)', async ({}, info) => {
  test.setTimeout(30 * 60_000)
  const app = await StachetaApp.launch()
  const porniri: (Pornire & { nr: number })[] = []
  try {
    for (let nr = 1; nr <= PORNIRI; nr += 1) {
      if (nr > 1) await app.restart()
      const inainte = citeste(jurnal(app)).length
      const eroriPagina: string[] = []
      app.page.on('pageerror', error => { eroriPagina.push(String(error).slice(0, 200)) })
      let primulEcranMs: number | null = null
      await expect.poll(async () => {
        primulEcranMs = ((await app.pulse()) as { homeReadyMs?: number | null }).homeReadyMs ?? null
        return primulEcranMs
      }, { timeout: 60_000, intervals: [250, 500, 1000] }).not.toBeNull().catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 11_000))
      const nou = citeste(jurnal(app)).slice(inainte)
      const documentMut = nou.includes('studio document silent')
      const eroriJurnal = (nou.match(/studio page error/gu) ?? []).length
      porniri.push({ nr, primulEcranMs, documentMut, eroriPagina: eroriPagina.length + eroriJurnal })
    }
  } finally {
    const v = verdictPorniri(porniri, PORNIRI)
    info.annotations.push({ type: 'porniri', description: JSON.stringify({ exe: app.exe, porniri, ...v }) })
    await app.stop().catch(() => undefined)
  }
  const v = verdictPorniri(porniri, PORNIRI)
  if (!v.ok) throw new Error(`${v.fel} · ${JSON.stringify(porniri)}`)
})
