// Proba 7 (P21): aplicația rezistă o zi întreagă. Stă pornită 8 ore și e folosită ca de un om care lucrează rar:
// la câteva minute schimbă conversația, scrie ceva în căsuță și șterge, deschide și închide Activity; o dată pe oră
// îi dă agentului o cerere mică. La fiecare 10 minute se scrie pe disc câtă memorie și câte handle-uri ține
// aplicația cu tot ce a pornit ea; rândul de la fiecare oră intră în verdict.
// Rândurile se scriu pe loc în <rezultate>/resurse.jsonl, deci o probă întreruptă lasă tot ce a măsurat până atunci.
//   SABOTAJ_ZI_ORE=8          câte ore (implicit 8). O fracție sub 1 verifică scriptul într-un singur interval scurt.
//   SABOTAJ_ZI_GEST_MIN=5     la câte minute un gest fără agent (implicit 5)
//   SABOTAJ_ZI_CERERI=8       câte cereri către agent în total, una pe oră de la început (implicit câte ore);
//                             după ele aplicația rămâne pornită și folosită, doar cu măsurători
import { expect, test } from '@playwright/test'
import { appendFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, openConversation } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'
import { arbore, sumar, toateProcesele } from './procese.ts'
import { verdictZiIntreaga, type OraDeLucru } from './verdict.ts'

const mediu = getEnvironment()
const ORE = Number(mediu.SABOTAJ_ZI_ORE || 8)
const GEST_MIN = Number(mediu.SABOTAJ_ZI_GEST_MIN || 5)
const PROBA_SCURTA = ORE > 0 && ORE < 1
const INTERVALE = PROBA_SCURTA ? 1 : ORE
const CERERI = Number(mediu.SABOTAJ_ZI_CERERI || (PROBA_SCURTA ? 0 : ORE))
const MASURA_MIN = 10
if (!PROBA_SCURTA && (!Number.isSafeInteger(ORE) || ORE < 1)) throw new Error('Durata probei trebuie să fie de cel puțin o oră întreagă sau o fracție pozitivă dintr-o oră.')
if (!Number.isSafeInteger(CERERI) || CERERI < 0 || (PROBA_SCURTA && CERERI > 0)) throw new Error('Proba scurtă are zero cereri. Bugetul trebuie să fie un număr întreg de cereri.')
const numeProba = PROBA_SCURTA ? 'Sabotaj 7 — probă scurtă fără agent' : `Sabotaj 7 — o zi întreagă: aplicația stă pornită și folosită ${ORE} ore, cu memoria și handle-urile notate (Claude)`

test(numeProba, async ({}, info) => {
  test.setTimeout((ORE * 60 + 45) * 60_000)
  const rezultate = mediu.STACHETA_REZULTATE ?? info.outputDir
  const jurnal = path.join(rezultate, 'resurse.jsonl')
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S7')
  let eroriPagina = 0
  const ascultaErori = () => app.page.on('pageerror', () => { eroriPagina += 1 })
  const start = Date.now()
  const minute = () => Math.round((Date.now() - start) / 60_000)
  const masoara = (fel: 'la-10-minute' | 'la-ora', ora: number) => {
    const { total, peNume } = sumar(arbore(toateProcesele({ cuComanda: false }), app.pid))
    const rand = { la: new Date().toISOString(), minut: minute(), fel, ora, ...total, peNume }
    appendFileSync(jurnal, JSON.stringify(rand) + '\n')
    return rand
  }
  const ore: OraDeLucru[] = []
  try {
    const doua = await pas(info, app, 'Ai un proiect cu două conversații', 'Aplicația e gata de lucru', async () => {
      await a.proiect({ 'jurnal.txt': '' }, undefined, { selecteazaAgentul: CERERI > 0 })
      const prima = a.w
      const route = '/api/codevalanche/workspaces/' + encodeURIComponent(a.w.id)
      const aDoua = { ...a.w, conversationId: (await api(app, route + '/conversations', 'POST', { title: 'A doua conversație' })).conversation.id as string }
      ascultaErori()
      writeFileSync(jurnal, '')
      masoara('la-ora', 0)
      return { prima, aDoua }
    })
    // Gestul omului care nu cere nimic agentului: altă conversație, câteva cuvinte scrise și șterse, Activity.
    const gest = async (n: number) => {
      await openConversation(app, n % 2 ? doua.aDoua : doua.prima)
      await composerInput(app).fill(`mă gândesc la pasul ${n}`)
      await app.page.waitForTimeout(1500)
      await composerInput(app).fill('')
      const activity = app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first()
      if (await activity.isVisible().catch(() => false)) { await activity.click().catch(() => undefined); await app.page.waitForTimeout(800); await app.page.keyboard.press('Escape').catch(() => undefined) }
    }
    for (let ora = 1; ora <= INTERVALE; ora++) {
      const cuCerere = ora <= CERERI
      await pas(info, app, cuCerere ? `Ora ${ora}: lucrezi rar, apoi dai o cerere mică` : `Intervalul ${ora}: lucrezi fără agent`, 'Aplicația răspunde la gesturi, iar resursele sunt notate', async () => {
        const capat = start + (PROBA_SCURTA ? ORE : ora) * 60 * 60_000
        const capatGesturi = capat - (PROBA_SCURTA ? 0 : 3 * 60_000)
        let gesturi = 0, urmatoareaMasura = Date.now() + MASURA_MIN * 60_000, aplicatiaRaspunde = true
        while (Date.now() < capatGesturi) {
          try { await gest(++gesturi) } catch (cause) { aplicatiaRaspunde = false; info.annotations.push({ type: 'gest-esuat', description: JSON.stringify({ ora, minut: minute(), cauza: String(cause).slice(0, 200) }) }) }
          if (Date.now() >= urmatoareaMasura) { masoara('la-10-minute', ora); urmatoareaMasura += MASURA_MIN * 60_000 }
          await app.page.waitForTimeout(Math.max(1000, Math.min(GEST_MIN * 60_000, capatGesturi - Date.now())))
        }
        // Cererea orei, în prima conversație: un rând în jurnal. Mică, pe modelul cel mai ieftin.
        let cerereRaspunsa = !cuCerere
        if (cuCerere) try {
          await openConversation(app, doua.prima)
          a.w = doua.prima
          const inainte = a.verificari.length
          await a.cere(`Please add one line with the text "ora ${ora}" at the end of jurnal.txt (the file is already there; keep its lines).`, `ORA${ora}`)
          cerereRaspunsa = a.verificari.slice(inainte).every(v => v.ok) && a.linii('jurnal.txt').includes(`ora ${ora}`)
        } catch (cause) { info.annotations.push({ type: 'cerere-esuata', description: JSON.stringify({ ora, cauza: String(cause).slice(0, 200) }) }) }
        await app.page.waitForTimeout(Math.max(0, capat - Date.now()))
        const rand = masoara('la-ora', ora)
        const oraDeLucru: OraDeLucru = { ora, privatMB: rand.privatMB, handleuri: rand.handleuri, cerereRaspunsa, aplicatiaRaspunde, eroriPagina }
        ore.push(oraDeLucru)
        eroriPagina = 0
        info.annotations.push({ type: 'ora', description: JSON.stringify({ ...oraDeLucru, memorieMB: rand.memorieMB, procese: rand.procese, fire: rand.fire, gesturi, cuCerere }) })
        if (!cerereRaspunsa || !aplicatiaRaspunde) throw new Error(`ora ${ora}: ${!aplicatiaRaspunde ? 'aplicația nu a răspuns la un gest' : 'cererea nu a primit răspuns'}`)
        return { inRaport: true, ...oraDeLucru }
      }).catch(() => undefined)
    }
    const v = verdictZiIntreaga(ore, INTERVALE)
    info.annotations.push({ type: PROBA_SCURTA ? 'zi-intreaga-scurta' : 'zi-intreaga', description: JSON.stringify({ ore: ORE, durataMinute: ORE * 60, ...v, primaOra: ore[0] ?? null, ultimaOra: ore.at(-1) ?? null }) })
    expect(v, numeProba).toMatchObject({ fel: 'rezista' })
  } finally { await app.stop().catch(() => undefined) }
})
