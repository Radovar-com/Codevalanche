// Proba 2 din MANDAT-BUILDER-ACTUALIZARE (28 nov 2026): prima pornire a versiunii noi pe profilul lăsat de cea veche.
// Versiunea veche (STACHETA_EXE) face un proiect, o setare și o conversație cu răspuns; apoi se închide și pornește
// versiunea nouă (SABOTAJ_COPIE_NOUA) pe ACELAȘI profil. Verde = ecranul de lucru în sub 10 s (după pulsul aplicației,
// din clipa pornirii procesului), proiectul și conversația la loc, mesajul o singură dată, setarea la loc, nicio eroare
// de pagină. Timpul până la primul ecran se scrie ca cifră în adnotarea `dupa-actualizare`.
// Ce NU acoperă: instalatorul și „Restart to update” (proba 1). Aici: o versiune nouă care nu pornește repede sau nu
// mai citește ce a lăsat cea veche.
//   SABOTAJ_COPIE_NOUA=<folderul sau exe-ul copiei candidate>   obligatoriu
import { expect, test } from '@playwright/test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, ids, openConversation, response } from '../lib/user-journeys.ts'
import { patchBlock, writeChange } from '../specs/areas/z-setari.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'
import { verdictDupaActualizare } from './verdict.ts'

const SETARI = '/api/codevalanche-desktop/settings'
const exeDin = (cale: string) => existsSync(cale) && statSync(cale).isDirectory() ? path.join(cale, 'Codevalanche.exe') : cale
const versiuneaCopiei = (exe: string) => {
  try { return String(JSON.parse(readFileSync(path.join(path.dirname(exe), 'resources/build-info/creator-desktop-build-info.json'), 'utf8')).version) } catch { return '?' }
}

test('Sabotaj 4 — prima pornire după actualizare: sub 10 s, totul la loc (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const copieNoua = getEnvironment().SABOTAJ_COPIE_NOUA
  const noua = copieNoua ? exeDin(path.resolve(copieNoua)) : ''
  expect(noua && existsSync(noua), 'SABOTAJ_COPIE_NOUA trebuie să arate spre copia candidată a aplicației').toBeTruthy()
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S4')
  const cod = a.cod('VECHE')
  const cerere = `Create the file veche.txt with the single line VECHE. When you are done, tell me in one short sentence and include the code ${cod}.`
  const setare = async () => {
    const r = await response(app, SETARI)
    return r.status === 200 ? String((r.data as { settings?: { composer?: { followUpBehavior?: unknown } } })?.settings?.composer?.followUpBehavior ?? '') || null : null
  }
  try {
    await pas(info, app, 'Pe versiunea veche: un proiect, o setare schimbată, o cerere dusă la capăt', 'Răspunsul e pe ecran, fișierul e în proiect', async () => {
      await enterGuest(app)
      await writeChange(app, patchBlock('composer', { followUpBehavior: 'queue' }))
      await a.proiect({ 'README.md': '# Proiect de proba\n' })
      await a.trimite(cerere)
      expect(await a.raspuns(cod), 'cererea de pe versiunea veche a primit răspuns').toContain(cod)
      expect((await api(app, SETARI)).ok).not.toBe(false)
    })
    await pas(info, app, 'Actualizezi: pornești versiunea nouă pe același profil', 'Ecranul de lucru în sub 10 s; proiectul, conversația și setarea la loc; nicio eroare de pagină', async () => {
      const eroriPagina: string[] = []
      let aPornit = true
      let primulEcranMs: number | null = null
      let versiune = '?'
      try {
        await app.repornesteCu(noua)
        app.page.on('pageerror', error => { eroriPagina.push(String(error).slice(0, 300)) })
        await expect.poll(async () => {
          const puls = await app.pulse()
          versiune = String(puls.version ?? '?')
          const ms = (puls as { homeReadyMs?: unknown }).homeReadyMs
          primulEcranMs = typeof ms === 'number' ? ms : null
          return primulEcranMs
        }, { timeout: 60_000, intervals: [250, 500, 1000] }).not.toBeNull()
        await enterGuest(app)
        await openConversation(app, a.w)
      } catch (cause) { aPornit = false; info.annotations.push({ type: 'pornire-esuata', description: String(cause).slice(0, 400) }) }
      if (aPornit) await expect.poll(async () => (await a.raspunsuri()).some(text => text.includes(cod)), { timeout: 30_000 }).toBe(true).catch(() => undefined)
      const observat = {
        aPornit, versiune, versiuneAsteptata: versiuneaCopiei(noua), primulEcranMs,
        proiectVazut: aPornit && (await app.page.getByTestId(ids.sidebar).filter({ hasText: a.w.name }).count().catch(() => 0)) > 0,
        raspunsVechiPeEcran: aPornit && (await a.raspunsuri()).some(text => text.includes(cod)),
        buleVechi: aPornit ? await a.bule(cerere.slice(0, 60)) : 0,
        setare: aPornit ? await setare().catch(() => null) : null,
        setareAsteptata: 'queue',
        eroriPagina,
      }
      const v = verdictDupaActualizare(observat)
      info.annotations.push({ type: 'dupa-actualizare', description: JSON.stringify({ exe: app.exe, ...observat, ...v }) })
      if (!v.ok) throw new Error(`${v.fel} · ${JSON.stringify(observat)}`)
    })
  } finally { await app.stop().catch(() => undefined) }
})
