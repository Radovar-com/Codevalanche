// Proba 2 care strică intenționat: internetul aplicației de test e tăiat în timp ce agentul scrie un răspuns.
// Legăturile agentului trec printr-un proxy al probei (HTTPS_PROXY); tăierea rupe doar drumul aplicației de
// test, internetul calculatorului rămâne neatins. Se verifică ce vede omul: îi spune aplicația ceva, rămâne pe
// ecran ce se scrisese, poate opri, își revine când internetul se întoarce, și e totul la loc după redeschidere.
//   SABOTAJ_ASTEPTARE_S=180   cât se așteaptă să ajungă singură în repaus înainte de Stop (implicit 180 s)
import { expect, test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { enterGuest, openConversation } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'
import { Internet } from './unelte.ts'
import { verdictInternetTaiat } from './verdict.ts'

const ASTEPTARE_S = Number(getEnvironment().SABOTAJ_ASTEPTARE_S || 180)
// Rânduri care spun omului ce s-a întâmplat: o eroare de legătură sau o reîncercare, în orice limbă a interfeței.
const ANUNT = /(connection|network|offline|internet|unreachable|retry|retrying|timed out|conexiun|re[țt]ea|reîncerc|f[ăa]r[ăa] internet)[^\n]{0,160}/iu

test('Sabotaj 2 — internet tăiat în timpul unui răspuns: omul e anunțat, nimic nu se pierde, aplicația își revine (Claude)', async ({}, info) => {
  test.setTimeout(40 * 60_000)
  const internet = new Internet()
  const proxy = await internet.porneste()
  const mediu = getEnvironment()
  const vechi = { HTTPS_PROXY: mediu.HTTPS_PROXY, HTTP_PROXY: mediu.HTTP_PROXY, NO_PROXY: mediu.NO_PROXY }
  // Aplicația de test moștenește mediul; legăturile locale (CDP, serverul aplicației) nu trec prin proxy.
  Object.assign(mediu, { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' })
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S2')
  const cereri: string[] = []
  try {
    const codVechi = a.cod('VECHI')
    await pas(info, app, 'Ai o conversație cu un răspuns primit', 'Agentul răspunde, iar legăturile lui trec prin proxy-ul probei', async () => {
      await a.proiect({ 'README.md': '# Proiect de proba\n' })
      cereri.push(`Create the file vechi.txt with the single line VECHI. When you are done, tell me in one short sentence and include the code ${codVechi}.`)
      await a.trimite(cereri[0]!)
      expect(await a.raspuns(codVechi)).toContain(codVechi)
      info.annotations.push({ type: 'internet', description: JSON.stringify({ gazde: [...new Set(internet.gazde)], legaturi: internet.gazde.length }) })
    })
    const legaturiInainte = internet.catre(/anthropic|claude/iu)
    let scrisLaTaiere = 0, scrisMinimDupa = 0, anunt: string | null = null, repausSingurDupaS: number | null = null, stopAMers: boolean | null = null
    const scris = async () => (await a.raspunsuri()).filter(text => !text.includes(codVechi)).join('\n').length
    await pas(info, app, 'Ceri un răspuns lung și, cât se scrie, internetul se taie', `Ecranul îți spune ce s-a întâmplat sau conversația ajunge în repaus în cel mult ${ASTEPTARE_S} s; ce s-a scris rămâne`, async () => {
      cereri.push('Write the numbers from 1 to 4000 in your reply, one per line, as plain text. Do not use any tool and do not create files.')
      await a.trimite(cereri[1]!)
      await expect.poll(scris, { timeout: 120_000, intervals: [250, 500] }).toBeGreaterThan(300).catch(() => undefined)
      scrisLaTaiere = await a.stopVizibil() ? await scris() : 0
      internet.taie()
      scrisMinimDupa = scrisLaTaiere
      const start = Date.now()
      while (Date.now() - start < ASTEPTARE_S * 1000) {
        await app.page.waitForTimeout(2000)
        scrisMinimDupa = Math.min(scrisMinimDupa, await scris())
        const pagina = await app.page.locator('main').first().innerText().catch(() => '')
        anunt ??= ANUNT.exec(pagina)?.[0]?.trim() ?? null
        if (!(await a.stopVizibil())) { repausSingurDupaS = Math.round((Date.now() - start) / 1000); break }
      }
      if (repausSingurDupaS === null) {
        await a.apasaStop().catch(() => undefined)
        stopAMers = await a.inRepaus(90_000)
      }
      const pagina = await app.page.locator('main').first().innerText().catch(() => '')
      anunt ??= ANUNT.exec(pagina)?.[0]?.trim() ?? null
      scrisMinimDupa = Math.min(scrisMinimDupa, await scris())
      info.annotations.push({ type: 'internet-taiat', description: JSON.stringify({ legaturiInainte, scrisLaTaiere, scrisMinimDupa, anunt, repausSingurDupaS, stopAMers }) })
    })
    let reluat = false
    await pas(info, app, 'Internetul se întoarce și dai o cerere nouă', 'Agentul răspunde și face ce i-ai cerut', async () => {
      internet.leaga()
      const cod = a.cod('INAPOI')
      cereri.push(`Create the file inapoi.txt with the single line INAPOI. When you are done, tell me in one short sentence and include the code ${cod}.`)
      await a.trimite(cereri[2]!)
      reluat = (await a.raspuns(cod)).includes(cod) && a.linii('inapoi.txt').join('|') === 'INAPOI'
    })
    await pas(info, app, 'Închizi aplicația și o redeschizi', 'Fiecare mesaj al tău e o singură dată, răspunsul dinaintea tăierii e la loc', async () => {
      await app.restart(); await enterGuest(app); await openConversation(app, a.w)
      await expect.poll(async () => (await a.raspunsuri()).some(text => text.includes(codVechi)), { timeout: 60_000 }).toBe(true).catch(() => undefined)
      const observat = {
        legaturiInainte, scrisLaTaiere, scrisMinimDupa, anunt, repausSingurDupaS, stopAMers, reluat,
        buleDupaRepornire: await Promise.all(cereri.map(text => a.bule(text.slice(0, 60)))),
        raspunsVechiDupaRepornire: (await a.raspunsuri()).some(text => text.includes(codVechi)),
      }
      const v = verdictInternetTaiat(observat)
      info.annotations.push({ type: 'verdict-internet', description: JSON.stringify({ ...observat, ...v }) })
      if (!v.ok) throw new Error(`${v.fel}${v.alProbei ? ' (al probei, nu al aplicației)' : ''} · ${JSON.stringify(observat)}`)
    })
  } finally {
    await app.stop().catch(() => undefined)
    await internet.opreste()
    for (const [key, value] of Object.entries(vechi)) { if (value === undefined) delete mediu[key]; else mediu[key] = value }
  }
})
