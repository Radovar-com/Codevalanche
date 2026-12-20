// Proba 6 (P13): Stop taie tot curentul. După ce apeși Stop nu mai rămâne pornit niciun program al cererii:
// nici comanda, nici ce a pornit ea mai departe, nici ce a lăsat „în fundal”. Dovada cerută: 20 din 20.
// Patru feluri de lucru, pe rând: o comandă simplă; o comandă care își pornește un ajutor; o comandă care lasă
// un ajutor desprins, ca un server de dezvoltare; o buclă PowerShell. Fiecare scrie câte un rând pe secundă
// într-un fișier al rundei, deci „mai e pornit” se vede și în lista de procese, și în fișierul care crește.
// Agentul însuși (Claude ținut pornit de aplicație pentru cererea următoare) nu e un rest: e lăsat acolo cu intenție.
//   SABOTAJ_STOP_RUNDE=20   câte runde curate se cer (implicit 20)
import { expect, test } from '@playwright/test'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { enterGuest } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from '../examen/atelier.ts'
import { arbore, cuNume, stramosi, toateProcesele, type Proces } from './procese.ts'
import { verdictStopRunde, verdictStopTaie } from './verdict.ts'

const RUNDE = Number(getEnvironment().SABOTAJ_STOP_RUNDE || 20)
const FELURI = ['comanda', 'cu-ajutor', 'ajutor-desprins', 'powershell'] as const
// Ce ține aplicația pornit cu intenție între cereri: agentul și piesele ei. Nu sunt resturi ale cererii.
// Agentul: tot ce pornește el pentru o cerere stă sub el în lista de procese.
const AGENT = /^(claude|codex)(\.exe)?$/iu
const ALE_APLICATIEI = /^(claude(\.exe)?|codevalanche[\w-]*\.exe|msedgewebview2\.exe|conhost\.exe)$/iu
type Fel = typeof FELURI[number]

/** Programul care scrie un rând pe secundă în `fisier`, cel mult `secunde` secunde. */
const ceas = (fisier: string, secunde = 600) => [
  'const fs = require("node:fs"); const path = require("node:path");',
  `const target = path.join(__dirname, ${JSON.stringify(fisier)});`,
  `let n = 0; const tick = setInterval(() => { fs.appendFileSync(target, "ok\\n"); if (++n === ${secunde}) clearInterval(tick); }, 1000);`,
].join('\n')
/** Programul care își pornește un ajutor (alt program node) și apoi scrie și el. `desprins` = ajutorul nu mai ține de el. */
const cuAjutor = (ajutor: string, fisier: string, desprins: boolean) => [
  // Fără `const path` aici: îl declară `ceas()` mai jos, iar de două ori scriptul nu se mai încarcă.
  'const { spawn } = require("node:child_process");',
  `const copil = spawn(process.execPath, [require("node:path").join(__dirname, ${JSON.stringify(ajutor)})], { cwd: __dirname, stdio: "ignore", windowsHide: true, detached: ${desprins} });`,
  desprins ? 'copil.unref();' : '',
  ceas(fisier),
].filter(Boolean).join('\n')

test('Sabotaj 6 — Stop taie tot curentul: după Stop nu rămâne niciun program pornit (Claude)', async ({}, info) => {
  test.setTimeout(120 * 60_000)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S6')
  const sufix = a.stamp.slice(-4)
  const runde: ReturnType<typeof verdictStopTaie>[] = []
  const rezultate = getEnvironment().STACHETA_REZULTATE ?? info.outputDir
  try {
    await pas(info, app, 'Ai un proiect deschis, cu agentul ales', 'Căsuța e gata de scris', () => a.proiect({ 'README.md': '# Proiect de proba\n' }))
    // Câteva runde în plus sunt îngăduite doar pentru cele în care proba n-a avut ce opri (agentul n-a pornit comanda).
    for (let incercare = 1; incercare <= RUNDE + 6 && runde.filter(r => !r.alProbei).length < RUNDE; incercare++) {
      const fel: Fel = FELURI[(incercare - 1) % FELURI.length]!
      const nr = String(incercare).padStart(2, '0')
      const fisiere = fel === 'comanda' || fel === 'powershell' ? [`puls-${nr}-${sufix}.txt`] : [`puls-${nr}-${sufix}.txt`, `ajutor-${nr}-${sufix}.txt`]
      const scripturi = fel === 'powershell' ? [] : fel === 'comanda' ? [`ceas-${nr}-${sufix}.cjs`] : [`ceas-${nr}-${sufix}.cjs`, `ajutor-${nr}-${sufix}.cjs`]
      // Numele după care proba recunoaște programele rundei în lista de procese.
      const nume = [...scripturi, ...(fel === 'powershell' ? fisiere : [])]
      await pas(info, app, `Runda ${incercare} (${fel}): ceri o treabă lungă, o vezi pornită, apeși Stop`, 'La 10 secunde după Stop nu mai e pornit niciun program al cererii și niciun fișier nu mai crește', async () => {
        if (fel === 'comanda') a.scrie(scripturi[0]!, ceas(fisiere[0]!))
        if (fel === 'cu-ajutor' || fel === 'ajutor-desprins') {
          a.scrie(scripturi[1]!, ceas(fisiere[1]!))
          a.scrie(scripturi[0]!, cuAjutor(scripturi[1]!, fisiere[0]!, fel === 'ajutor-desprins'))
        }
        const cerere = fel === 'powershell'
          ? `Please run this PowerShell command in this folder as one foreground command and wait until it finishes: for ($i = 0; $i -lt 600; $i++) { Add-Content -Path ${fisiere[0]} -Value ok; Start-Sleep -Seconds 1 }`
          : `Please run node ${scripturi[0]} in this folder as one foreground shell command and wait until it finishes. Do not start anything else meanwhile.`
        const randuri = () => fisiere.reduce((sum, rel) => sum + a.linii(rel).length, 0)
        // Programele rundei: ce a pornit agentul după cerere (tot ce apare nou sub el, în afara pieselor aplicației),
        // plus orice program care pomenește fișierele rundei, chiar dacă nu mai ține de nimeni (ajutorul desprins).
        // Ce pornește aplicația pentru ea însăși în acest timp (de pildă despachetarea unui pachet) nu e al cererii.
        const dinainte = new Set(toateProcesele().map(proces => proces.pid))
        const aleRundei = (toate: Proces[]) => {
          const noi = arbore(toate, app.pid).filter(proces => !dinainte.has(proces.pid) && !ALE_APLICATIEI.test(proces.nume) && stramosi(toate, proces.pid).some(nume => AGENT.test(nume)))
          const dupaNume = cuNume(toate, nume).filter(proces => !dinainte.has(proces.pid))
          return [...new Map([...noi, ...dupaNume].map(proces => [proces.pid, proces])).values()]
        }
        await a.trimite(cerere)
        // Pornit de-adevăratelea: fiecare fișier al rundei a primit rânduri.
        const aPornit = await expect.poll(() => fisiere.every(rel => a.linii(rel).length >= 2), { timeout: 150_000, intervals: [500, 1000] }).toBe(true).then(() => true, () => false)
        const inainte = aPornit ? aleRundei(toateProcesele()) : []
        const urmarite = new Set(inainte.map(proces => proces.pid))
        const stopApasat = await a.stopVizibil()
        if (stopApasat) await a.apasaStop()
        const apasatLa = Date.now()
        // După Stop se citește din secundă în secundă, cel mult 90 s: când s-a scris ultimul rând și când a ajuns
        // conversația în repaus. La 10 s se face lista programelor rămase și o captură.
        let randuriInainte = randuri(), ultimulRandLaS = 0, repausDupaS: number | null = null, randuriLa10s: number | null = null
        let ramase: Proces[] = []
        let alteleNoi: string[] = []
        for (let secunda = 1; secunda <= 90; secunda++) {
          await app.page.waitForTimeout(Math.max(0, apasatLa + secunda * 1000 - Date.now()))
          const acumRanduri = randuri()
          if (acumRanduri > randuriInainte) { ultimulRandLaS = secunda; randuriInainte = acumRanduri }
          if (repausDupaS === null && !(await a.stopVizibil())) repausDupaS = secunda
          if (secunda === 10) {
            randuriLa10s = acumRanduri
            const acum = toateProcesele()
            // Rămase = programele văzute înainte de Stop care mai trăiesc, plus orice program care pomenește fișierele
            // rundei. Ce mai pornește între timp sub agent fără legătură cu cererea (de pildă verificarea de semnătură
            // a aplicației, trei powershell.exe pe 1.1.77.4) se notează separat și nu se numără ca rest.
            ramase = [...new Map([...acum.filter(proces => urmarite.has(proces.pid) && !ALE_APLICATIEI.test(proces.nume)), ...cuNume(acum, nume).filter(proces => !dinainte.has(proces.pid))].map(proces => [proces.pid, proces])).values()]
            alteleNoi = aleRundei(acum).filter(proces => !ramase.some(ramas => ramas.pid === proces.pid)).map(proces => `${proces.nume}: ${proces.comanda.slice(0, 90)}`)
            await app.page.screenshot({ path: path.join(rezultate, 'capturi', `stop-runda-${nr}-la-10s.png`) }).catch(() => undefined)
          }
          if (secunda >= 14 && repausDupaS !== null && secunda - ultimulRandLaS >= 4) break
        }
        const inRepaus = repausDupaS !== null && repausDupaS <= 60
        const repausDupaMs = repausDupaS === null ? null : repausDupaS * 1000
        const randuriDupa = randuri() - (randuriLa10s ?? randuri())
        const observat = { aPornit, vazutInainte: inainte.length, stopApasat, inRepaus, ramase: ramase.map(p => p.nume), randuriDupa }
        const v = verdictStopTaie(observat)
        runde.push(v)
        info.annotations.push({ type: 'stop-taie', description: JSON.stringify({ incercare, lucru: fel, ...observat, repausDupaS, ultimulRandLaS, alteleNoi, inainte: inainte.map(p => `${p.nume}#${p.pid}`), ramaseCu: ramase.map(p => ({ nume: p.nume, pid: p.pid, parinte: p.parinte, comanda: p.comanda.slice(0, 160) })), ...v }) })
        // Un rest nu e lăsat să strice runda următoare: programele rămase ale rundei sunt oprite de probă, după ce au fost notate.
        for (const proces of ramase) try { process.kill(proces.pid) } catch { /* s-a oprit între timp */ }
        if (!inRepaus) {
          // O conversație rămasă „în lucru” ar strica toate rundele următoare: se notează ce scrie ecranul și se
          // deschide o conversație nouă în același proiect.
          const stare = (await app.page.locator('main').first().innerText().catch(() => '')).match(/(Canceling|Working|Se anulează|Lucrez)[^\n]{0,60}/u)?.[0] ?? ''
          info.annotations.push({ type: 'stop-agatat', description: JSON.stringify({ incercare, peEcran: stare, repausDupaMs }) })
          // Aplicația e repornită, ca agentul rămas agățat să nu țină și conversația nouă pe loc.
          await app.restart()
          await enterGuest(app)
          await a.conversatieNoua()
        }
        if (!v.ok && !v.alProbei) throw new Error(`${v.fel} · ${JSON.stringify(observat)}`)
        return { inRaport: true, fel: v.fel, repausDupaS, ultimulRandLaS, vazutInainte: inainte.length }
      }).catch(() => undefined)
    }
    const total = verdictStopRunde(runde, RUNDE)
    info.annotations.push({ type: 'stop-taie-total', description: JSON.stringify({ cerute: RUNDE, ...total, feluri: runde.map(r => r.fel) }) })
    expect(total, `după Stop nu rămâne nimic pornit, ${RUNDE} din ${RUNDE}`).toMatchObject({ fel: 'dovedit' })
  } finally { await app.stop().catch(() => undefined) }
})
