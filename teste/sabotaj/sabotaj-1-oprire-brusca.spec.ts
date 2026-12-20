// Proba 1 care strică intenționat: aplicația e omorâtă brusc (ca la o pană de curent sau „End task”) chiar în
// timp ce salvează: o setare, ce ai scris în căsuță și, în rundele pare, mesajele unei cereri în lucru.
// După fiecare oprire aplicația e pornită din nou și se verifică, pe ecran și pe disc, că nimic nu s-a pierdut
// și nimic nu s-a stricat. Treapta 1, pasul „închid și revin, totul e la loc”, în varianta cea mai rea.
//   SABOTAJ_RUNDE=4   câte opriri bruște (implicit 4, la clipe diferite)
import { expect, test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, openConversation, response } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier, scriptTicuri } from '../examen/atelier.ts'
import { ciorneDePeDisc, fisiereRupte } from './unelte.ts'
import { verdictOprireBrusca } from './verdict.ts'

const RUNDE = Number(getEnvironment().SABOTAJ_RUNDE || 4)
const SETARI = '/api/codevalanche-desktop/settings'

test('Sabotaj 1 — oprire bruscă în timpul unei salvări: nimic pierdut, nimic stricat (Claude)', async ({}, info) => {
  test.setTimeout(40 * 60_000)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'claude-code', 'S1')
  const codVechi = a.cod('VECHI')
  const cerereVeche = `Create the file vechi.txt with the single line VECHI. When you are done, tell me in one short sentence and include the code ${codVechi}.`
  try {
    await pas(info, app, 'Ai un proiect cu o cerere dusă la capăt', 'Răspunsul e pe ecran și fișierul e în proiect', async () => {
      await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
      await a.trimite(cerereVeche)
      expect(await a.raspuns(codVechi), 'cererea de început a primit răspuns').toContain(codVechi)
      expect(a.linii('vechi.txt').join('|')).toBe('VECHI')
    })
    const citesteSetarea = async () => {
      const r = await response(app, SETARI)
      return r.status === 200 ? String((r.data as { settings?: { composer?: { followUpBehavior?: unknown } } })?.settings?.composer?.followUpBehavior ?? '') || null : null
    }
    let ciornaVeche = ''
    for (let runda = 1; runda <= RUNDE; runda++) {
      // Clipa opririi diferă de la o rundă la alta: de la „abia a pornit salvarea” până la „aproape gata”.
      const dupaMs = [60, 250, 700, 1500, 30, 400, 1000, 2500][(runda - 1) % 8]!
      // Rundele pare au o cerere a agentului în clipa opririi: runda 2 (și 6…) una care lucrează deja, runda 4 (și 8…)
      // una abia trimisă, omorâtă în primele clipe, înainte ca agentul să fi pornit. Pe 1.1.76, a doua fel de oprire a
      // lăsat conversația blocată: orice cerere de după rămânea la „Working · Starting” (27 nov, s1-27131443).
      const cerere: 'fara' | 'in-lucru' | 'abia-trimisa' = runda % 2 === 1 ? 'fara' : runda % 4 === 2 ? 'in-lucru' : 'abia-trimisa'
      await pas(info, app, `Runda ${runda}: omori aplicația la ${dupaMs} ms după ce a început să salveze${cerere === 'in-lucru' ? ', cu o cerere în lucru' : cerere === 'abia-trimisa' ? ', cu o cerere abia trimisă' : ''}`, 'După repornire totul e la loc: setarea, conversația, fișierul; ce era în căsuță e întreg sau lipsește, niciodată stricat', async () => {
        const inainte = await citesteSetarea()
        // Doar ce se rupe la oprire: unele unelte își țin de la pornire fișiere goale (mcp_config.json al lui Gemini).
        const rupteDinainte = new Set(fisiereRupte(app.profileRoot))
        const tinta = inainte === 'queue' ? 'steer' : 'queue'
        const ciornaNoua = `Ciorna rundei ${runda} ${a.stamp}`
        if (cerere === 'abia-trimisa') await a.trimite('Run node tic.cjs here as one foreground shell command and wait until it finishes.')
        if (cerere === 'in-lucru') {
          // Cererea trebuie să pornească de-adevăratelea: fișierul crește față de cât avea (rundele dinainte au lăsat
          // rânduri în el). O cerere care nu mai pornește după o oprire bruscă e chiar stricăciunea căutată.
          const aveau = a.linii('tic.txt').length
          await a.trimite('Run node tic.cjs here as one foreground shell command and wait until it finishes.')
          const aPornitCererea = await expect.poll(() => a.linii('tic.txt').length, { timeout: 120_000 }).toBeGreaterThanOrEqual(aveau + 2).then(() => true, () => false)
          if (!aPornitCererea) {
            const stare = (await app.page.locator('main').first().innerText().catch(() => '')).match(/(Working|Lucrez)[^\n]{0,80}/u)?.[0] ?? ''
            info.annotations.push({ type: 'cerere-nepornita', description: JSON.stringify({ runda, asteptatS: 120, peEcran: stare, randuri: a.linii('tic.txt').length }) })
            throw new Error(`cerere-nepornita-dupa-oprire · după opririle dinainte, cererea nu a pornit în 120 s; pe ecran: „${stare}”`)
          }
        }
        // Furtuna de salvări, neașteptată: setarea, apoi ce scrii în căsuță.
        void app.page.evaluate(async ({ route, tinta }) => {
          const current = await fetch(route).then(r => r.json())
          const settings = { ...current.settings, composer: { ...current.settings.composer, followUpBehavior: tinta } }
          await fetch(route, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-codevalanche-settings-revision': current.revision }, body: JSON.stringify(settings) })
        }, { route: SETARI, tinta }).catch(() => undefined)
        await composerInput(app).fill(ciornaNoua).catch(() => undefined)
        await app.page.waitForTimeout(dupaMs).catch(() => undefined)
        await app.omoara()
        // Ce a rămas pe disc în clipa opririi, înainte ca repornirea să citească (diagnostic pentru „ciorna-stricata”).
        const peDisc = ciorneDePeDisc(app.profileRoot)
        let aPornit = true
        try { await app.restart(); await enterGuest(app); await openConversation(app, a.w) } catch (cause) { aPornit = false; info.annotations.push({ type: 'pornire-esuata', description: String(cause).slice(0, 400) }) }
        const inRepaus = aPornit ? await a.inRepaus(180_000) : false
        const observat = {
          aPornit,
          setare: aPornit ? await citesteSetarea().catch(() => null) : null,
          setariPosibile: ['queue', 'steer'],
          raspunsVechiPeEcran: aPornit && (await a.raspunsuri()).some(text => text.includes(codVechi)),
          buleVechi: aPornit ? await a.bule(cerereVeche.slice(0, 60)) : 0,
          lucruVechiIntreg: a.linii('vechi.txt').join('|') === 'VECHI',
          ciorna: aPornit ? await a.casuta() : '',
          ciornePosibile: [ciornaNoua, ciornaVeche, ''],
          fisiereRupte: fisiereRupte(app.profileRoot).filter(file => !rupteDinainte.has(file)),
          inRepaus,
        }
        const v = verdictOprireBrusca(observat)
        info.annotations.push({ type: 'oprire-brusca', description: JSON.stringify({ runda, dupaMs, cerere, setareInainte: inainte, setareCeruta: tinta, ...observat, ...v, peDisc }) })
        ciornaVeche = observat.ciorna
        if (aPornit) await composerInput(app).fill('').catch(() => undefined)
        if (!v.ok) throw new Error(`${v.fel} · ${JSON.stringify(observat)}`)
      })
    }
    await pas(info, app, 'După toate opririle dai o cerere nouă', 'Agentul răspunde și face ce i-ai cerut, în aceeași conversație', async () => {
      await a.cere('Create the file dupa.txt with the single line DUPA.', 'DUPA')
      const rele = a.verificari.filter(v => !v.ok)
      if (rele.length) {
        const stare = (await app.page.locator('main').first().innerText().catch(() => '')).match(/(Working|Lucrez)[^\n]{0,80}/u)?.[0] ?? ''
        info.annotations.push({ type: 'cerere-nepornita', description: JSON.stringify({ runda: 'final', asteptatS: 240, peEcran: stare, rele }) })
        throw new Error(`nu-mai-lucreaza-dupa-opriri · cererea de după opriri nu a primit răspuns în 240 s; pe ecran: „${stare}” · ${rele.map(v => v.ce).join('; ')}`)
      }
      expect(a.linii('dupa.txt').join('|')).toBe('DUPA')
      expect((await api(app, SETARI)).ok).not.toBe(false)
    })
  } finally { await app.stop().catch(() => undefined) }
})
