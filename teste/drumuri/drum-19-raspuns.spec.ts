// Treapta 1, pasul 4: cele trei linii ale agentului trebuie să se vadă întregi și o singură dată după redeschidere.
import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { raspunsNativ, raspunsPeEcran } from '../lib/adevar.ts'
import { verdictRaspuns } from '../lib/adevar-verdict.ts'
import { enterGuest, history, openConversation, readRun, seedBaseline, send } from '../lib/user-journeys.ts'
import { prepare, report } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

for (const harness of ['codex', 'claude-code'] as const) {
  test(`Răspunsul de trei linii apare o singură dată (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
    test.setTimeout(10 * 60_000)
    const app = await StachetaApp.launch()
    const marker = `RASPUNS_${crypto.randomUUID().slice(0, 8)}`
    const cerut = [1, 2, 3].map(n => `${marker}_${n}`).join('\n')
    try {
      const { w, runId } = await pas(info, app, 'Ceri trei linii exacte', 'Un singur răspuns nativ al agentului ales', async () => {
        await seedBaseline(app, false)
        const w = await prepare(app, harness, 'RASPUNS')
        return { w, runId: await send(app, w, `Reply exactly with the following three lines. No Markdown fences, no prefix, no tool use.\n${cerut}`) }
      })
      const initial = await pas(info, app, 'Compari ultima bulă cu răspunsul agentului', 'Textul coincide pe toate cele trei linii', async () => {
        let run = await readRun(app, runId)
        await expect.poll(async () => {
          run = await readRun(app, runId)
          return ['finished', 'failed', 'cancelled', 'interrupted'].includes(run.state?.status ?? '')
        }, { timeout: 120_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
        const agent = { raspunsuri: raspunsNativ(run), terminat: run.state?.status === 'finished' }
        let ecran = await raspunsPeEcran(app, marker)
        await expect.poll(async () => {
          ecran = await raspunsPeEcran(app, marker)
          return verdictRaspuns({ cerut, agent, ecran }).ok
        }, { timeout: 15_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
        const v = verdictRaspuns({ cerut, ecran, agent })
        info.annotations.push({ type: 'raspuns', description: JSON.stringify({ runId, cerut, ecran, agent, ...v }) })
        if (!v.ok) throw Error(v.fel)
        return { cerut, ecran, agent }
      })
      await pas(info, app, 'Închizi și redeschizi firul', 'Aceeași bulă și același răspuns salvat, o dată', async () => {
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
        await expect.poll(async () => (await raspunsPeEcran(app, marker)).bule, { timeout: 15_000 }).toBeGreaterThan(0).catch(() => undefined)
        const rows = await report(app, w)
        const salvat = { ...(await raspunsPeEcran(app, marker)),
          istoric: rows.filter(row => row.kind === 'agent' && row.body.includes(marker)).map(row => row.body) }
        const v = verdictRaspuns({ ...initial, salvat })
        const runs = await history(app, w)
        info.annotations.push({ type: 'raspuns-salvat', description: JSON.stringify({ runId, salvat, ...v, ture: runs.map(row => row.runId) }) })
        if (!v.ok) throw Error(v.fel)
        if (runs.length !== 1 || runs[0]?.runId !== runId) throw Error(runs.length > 1 ? 'dublat' : 'nesalvat')
      })
    } finally { await app.stop() }
  })
}
