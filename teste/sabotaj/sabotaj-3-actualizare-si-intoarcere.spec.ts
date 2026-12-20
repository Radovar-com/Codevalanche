// Proba 3 care strică intenționat: actualizare, apoi întoarcere la versiunea veche, pe ACELAȘI profil.
// Versiunea veche (STACHETA_EXE) face date; versiunea nouă (SABOTAJ_COPIE_NOUA) le deschide și adaugă ale ei;
// apoi versiunea veche pornește iar peste ce a scris cea nouă. La fiecare pas: aplicația pornește, conversația
// are toate răspunsurile, fiecare mesaj o singură dată, setarea e la loc, o cerere nouă merge.
// Ce NU acoperă: instalatorul și butonul „Restart to update” (drumul 40 acoperă primul lui pas). Aici se probează
// partea care pierde date: o versiune care nu mai poate citi ce a scris cealaltă.
//   SABOTAJ_COPIE_NOUA=<folderul sau exe-ul copiei mai noi>   obligatoriu
import { expect, test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, openConversation, response } from '../lib/user-journeys.ts'
import { patchBlock, writeChange } from '../specs/areas/z-setari.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'
import { fisiereRupte } from './unelte.ts'
import { verdictPeVersiune } from './verdict.ts'

const SETARI = '/api/codevalanche-desktop/settings'
const exeDin = (cale: string) => existsSync(cale) && statSync(cale).isDirectory() ? path.join(cale, 'Codevalanche.exe') : cale

test('Sabotaj 3 — actualizare, apoi întoarcere la versiunea veche: datele rămân întregi (Claude)', async ({}, info) => {
  test.setTimeout(40 * 60_000)
  const copieNoua = getEnvironment().SABOTAJ_COPIE_NOUA
  const noua = copieNoua ? exeDin(path.resolve(copieNoua)) : ''
  expect(noua && existsSync(noua), 'SABOTAJ_COPIE_NOUA trebuie să arate spre copia mai nouă a aplicației').toBeTruthy()
  const app = await StachetaApp.launch()
  const veche = app.exe
  const a = new Atelier(app, 'claude-code', 'S3')
  const cereri: { text: string; cod: string; fisier: string }[] = []
  const versiune = async () => String((await app.page.evaluate(() => (window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string): Promise<{ version?: string }> } }).__TAURI_INTERNALS__.invoke('playlist_health')).catch(() => ({ version: '?' }))).version ?? '?')
  const cerereNoua = async (nume: string) => {
    const cod = a.cod(nume), fisier = `${nume.toLowerCase()}.txt`
    const text = `Create the file ${fisier} with the single line ${nume}. When you are done, tell me in one short sentence and include the code ${cod}.`
    cereri.push({ text, cod, fisier })
    await a.trimite(text)
    return (await a.raspuns(cod)).includes(cod) && a.linii(fisier).join('|') === nume
  }
  const setare = async () => {
    const r = await response(app, SETARI)
    return r.status === 200 ? String((r.data as { settings?: { composer?: { followUpBehavior?: unknown } } })?.settings?.composer?.followUpBehavior ?? '') || null : null
  }
  const judeca = async (pasul: string, nume: string, peExe: string | null) => {
    let aPornit = true
    try {
      if (peExe) await app.repornesteCu(peExe)
      await enterGuest(app)
      if (peExe) await openConversation(app, a.w)
    } catch (cause) { aPornit = false; info.annotations.push({ type: 'pornire-esuata', description: `${pasul}: ${String(cause).slice(0, 400)}` }) }
    const vechi = [...cereri]
    if (aPornit && vechi.length) await expect.poll(async () => (await a.raspunsuri()).some(text => text.includes(vechi[0]!.cod)), { timeout: 60_000 }).toBe(true).catch(() => undefined)
    const raspunsuri = aPornit ? await a.raspunsuri() : []
    const observat = {
      aPornit,
      raspunsuri: vechi.map(c => raspunsuri.some(text => text.includes(c.cod))),
      bule: aPornit ? await Promise.all(vechi.map(c => a.bule(c.text.slice(0, 60)))) : vechi.map(() => 0),
      setare: aPornit ? await setare().catch(() => null) : null,
      setareAsteptata: 'queue',
      cerereNoua: aPornit ? await cerereNoua(nume).catch(() => false) : false,
    }
    const v = verdictPeVersiune(observat)
    info.annotations.push({ type: 'pe-versiune', description: JSON.stringify({ pasul, versiune: aPornit ? await versiune() : '?', exe: app.exe, fisiereRupte: fisiereRupte(app.profileRoot), fisiereVechi: vechi.map(c => a.linii(c.fisier).length > 0), ...observat, ...v }) })
    if (!v.ok) throw new Error(`${v.fel} · ${JSON.stringify(observat)}`)
  }
  try {
    await pas(info, app, 'Pe versiunea veche: un proiect, o setare schimbată, o cerere dusă la capăt', 'Răspunsul e pe ecran, fișierul e în proiect', async () => {
      await enterGuest(app)
      await writeChange(app, patchBlock('composer', { followUpBehavior: 'queue' }))
      await a.proiect({ 'README.md': '# Proiect de proba\n' })
      await judeca('versiunea veche, la început', 'VECHE', null)
      expect((await api(app, SETARI)).ok).not.toBe(false)
    })
    await pas(info, app, 'Actualizezi: pornești versiunea nouă pe același profil', 'Conversația, mesajele și setarea sunt la loc; o cerere nouă merge', () => judeca('după actualizare, pe versiunea nouă', 'NOUA', noua))
    await pas(info, app, 'Te întorci: pornești iar versiunea veche pe același profil', 'Conversația are și ce s-a făcut pe versiunea nouă; nimic pierdut, nimic dublat; o cerere nouă merge', () => judeca('după întoarcere, pe versiunea veche', 'INTORS', veche))
  } finally { await app.stop().catch(() => undefined) }
})
