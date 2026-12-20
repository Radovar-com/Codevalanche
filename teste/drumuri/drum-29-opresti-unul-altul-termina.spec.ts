// Treapta 1, pasul 5 („opresc”): oprești UN agent cât altul lucrează și termină. Sol nu a putut verifica asta cu
// mâna pe 1.1.75. Stop e pentru agentul oprit: se încheie și nu mai scrie nimic. Celălalt nu e atins: își termină
// treaba. Fiecare card spune starea agentului lui.
import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentDelegat, observaStarea, pregatesteCoordonator, turaDelegata } from '../lib/adevar.ts'
import { verdictOprireSelectiva } from '../lib/adevar-verdict.ts'
import { ids, openConversation, ownedPath, readRun, seedBaseline } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

test('Oprești un agent, iar celălalt își termină treaba (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  const lung = { marker: `LUNG_${stamp}`, file: `lung-${stamp}.txt`, final: `LUNG_${stamp}_GATA` }
  const scurt = { marker: `SCURT_${stamp}`, file: `scurt-${stamp}.txt`, final: `SCURT_${stamp}_GATA`, capat: `SCURT_${stamp}_CAPAT` }
  try {
    const coord = await pas(info, app, 'Deschizi Coordonatorul', 'Proiectul de probă se deschide', async () => {
      await seedBaseline(app, false)
      return pregatesteCoordonator(app)
    })
    const a = await pas(info, app, 'Pornești agentul cu sarcina lungă', 'Agentul are un fir propriu', () =>
      agentDelegat(app, coord, `Start exactly one Claude Haiku agent now, working directly in the project folder. Do not do its work. Give it this task verbatim: "Run one foreground shell command which appends ${lung.marker} plus a newline to ${lung.file} once per second for 150 seconds. After the command finishes, reply exactly ${lung.final}." Grant the agent full access.`))
    const b = await pas(info, app, 'Pornești al doilea agent, cu o sarcină scurtă', 'Al doilea agent are firul lui', () =>
      agentDelegat(app, coord, `Start exactly one more Claude Haiku agent now, working directly in the project folder. Do not do its work and do not touch the agent already working. Give it this task verbatim: "Run one foreground shell command which appends ${scurt.marker} plus a newline to ${scurt.file} once per second for 45 seconds, then appends ${scurt.capat} plus a newline to the same file. After the command finishes, reply exactly ${scurt.final}." Grant the agent full access.`))
    const lines = async (folder: string, file: string) => (await readFile(await ownedPath(app, path.join(folder, file)), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })).replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(Boolean)
    const folderA = a.worktreePath ?? coord.rootDir, folderB = b.worktreePath ?? coord.rootDir
    const runs = await pas(info, app, 'Amândoi lucrează', 'Fiecare scrie în fișierul lui', async () => {
      const runA = await turaDelegata(app, a.workspace), runB = await turaDelegata(app, b.workspace)
      await expect.poll(async () => (await lines(folderA, lung.file)).length, { timeout: 180_000, intervals: [500, 1000] }).toBeGreaterThanOrEqual(2)
      await expect.poll(async () => (await lines(folderB, scurt.file)).length, { timeout: 180_000, intervals: [500, 1000] }).toBeGreaterThanOrEqual(2)
      expect((await lines(folderB, scurt.file)).includes(scurt.capat), 'al doilea agent încă lucrează când îl oprești pe primul').toBe(false)
      return { runA, runB }
    })
    await pas(info, app, 'Deschizi primul agent și apeși Stop', 'Primul se oprește și nu mai scrie; al doilea își termină treaba; fiecare card spune adevărul', async () => {
      await openConversation(app, a.workspace)
      await app.page.getByTestId(ids.stop).click()
      await expect.poll(async () => String((await readRun(app, runs.runA)).state?.status), { timeout: 60_000, intervals: [250, 500] }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
      const liniiLaConfirmare = (await lines(folderA, lung.file)).length
      // Al doilea agent își termină treaba cât primul stă oprit.
      await expect.poll(async () => String((await readRun(app, runs.runB)).state?.status), { timeout: 240_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
      await app.page.waitForTimeout(15_000)
      const liniiDupaAsteptare = (await lines(folderA, lung.file)).length
      const efectB = await lines(folderB, scurt.file)
      const cardA = (await observaStarea(app, a.workspace, runs.runA, lung.final)).ecran.bara
      let cardB = (await observaStarea(app, b.workspace, runs.runB, scurt.final)).ecran.bara
      await expect.poll(async () => (cardB = (await observaStarea(app, b.workspace, runs.runB, scurt.final)).ecran.bara), { timeout: 30_000, intervals: [500, 1000] }).toBe('finished').catch(() => undefined)
      const observation = {
        oprit: { stare: String((await readRun(app, runs.runA)).state?.status), liniiLaConfirmare, liniiDupaAsteptare, card: cardA },
        celalalt: { stare: String((await readRun(app, runs.runB)).state?.status), efectComplet: efectB.at(-1) === scurt.capat && efectB.filter(line => line === scurt.capat).length === 1, card: cardB },
      }
      const v = verdictOprireSelectiva(observation)
      info.annotations.push({ type: 'oprire-selectiva', description: JSON.stringify({ runA: runs.runA, runB: runs.runB, liniiB: efectB.length, ...observation, ...v }) })
      if (!v.ok) throw Error(`${v.fel} · ${JSON.stringify(observation)}`)
    })
  } finally {
    await app.stop()
  }
})
