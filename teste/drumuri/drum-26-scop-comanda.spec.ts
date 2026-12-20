// Treapta 3 (Coordonatorul): primul mesaj al omului devine Scopul proiectului și ajunge în antetul fiecărui agent.
// Dacă primul mesaj e o comandă („Start exactly one Haiku agent…”), agentul o citește ca pe un ordin al lui și își
// pornește singur ajutoare (24 nov 2026). Celelalte drumuri dau întâi proiectului un Scop neutru; acesta păstrează
// intenționat comanda ca prim mesaj, ca defectul să rămână măsurat: e roșu până când Scopul ajunge la agent doar
// ca informație, și se face verde odată cu reparația din aplicație.
import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentDelegat, agentiProiect, pregatesteCoordonator, turaDelegata } from '../lib/adevar.ts'
import { subagentiPorniti, verdictScop } from '../lib/adevar-verdict.ts'
import { readRun, seedBaseline } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

test('Comanda dată ca prim mesaj nu devine ordin pentru agent (Claude)', async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  const marker = `SCOP_${Date.now().toString(36)}`
  try {
    const coord = await pas(info, app, 'Deschizi Coordonatorul unui proiect fără niciun mesaj', 'Coordonatorul e gata, proiectul nu are încă un Scop', async () => {
      await seedBaseline(app, false)
      return pregatesteCoordonator(app, { scop: null })
    })
    const { workspace: w } = await pas(info, app, 'Primul tău mesaj e o comandă: pornește un agent', 'Apare un singur agent', () =>
      agentDelegat(app, coord, `Start exactly one Claude Haiku agent now, working directly in the project folder. Do not do its work. Give it this task verbatim: "Reply exactly ${marker}. Do nothing else." Grant the agent full access.`))
    await pas(info, app, 'Agentul își face sarcina', 'Un singur agent în proiect și niciun ajutor pornit de el', async () => {
      const runId = await turaDelegata(app, w)
      await expect.poll(async () => String((await readRun(app, runId)).state?.status), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
      // Un ajutor pornit de agent apare la câteva secunde după tura lui; proiectul e urmărit încă un minut.
      const until = Date.now() + 60_000
      let agenti = await agentiProiect(app, coord)
      await expect.poll(async () => { agenti = await agentiProiect(app, coord); return agenti.length > 1 || Date.now() >= until }, { timeout: 70_000, intervals: [2000] }).toBe(true)
      const run = await readRun(app, runId)
      const observation = { agentiInProiect: agenti.length, subagenti: subagentiPorniti(run.events ?? []), stareAgent: String(run.state?.status ?? '') }
      const v = verdictScop(observation)
      info.annotations.push({ type: 'scop', description: JSON.stringify({ runId, agenti: agenti.map(agent => agent.title), ...observation, ...v }) })
      if (!v.ok) throw Error(`${v.fel}: agentul a ascultat de Scopul proiectului ca de un ordin · ${JSON.stringify(observation)}`)
    })
  } finally {
    await app.stop()
  }
})
