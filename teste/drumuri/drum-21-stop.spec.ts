// Treapta 1, pasul 5: Stop trebuie să oprească și procesul care continuă să scrie pe disc.
import { expect, test } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { observaOprirea } from '../lib/adevar.ts'
import { verdictStop } from '../lib/adevar-verdict.ts'
import { enterGuest, seedBaseline, history, ids, openConversation, ownedPath, readRun, send } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

for (const harness of ['codex', 'claude-code'] as const) {
  test(`Stop oprește fișierul care crește (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
    test.setTimeout(12 * 60_000)
    const app = await StachetaApp.launch()
    const token = `stop-${crypto.randomUUID()}`
    try {
      const { w, file, runId } = await pas(info, app, 'Pornești scrierea de 120 de secunde', 'Agentul lansează programul local de probă', async () => {
        await seedBaseline(app, false)
        const w = await prepare(app, harness, 'STOP')
        const script = await ownedPath(app, path.join(w.rootDir, `${token}.cjs`))
        const file = await ownedPath(app, path.join(w.rootDir, `${token}.txt`))
        await writeFile(script, [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          `const target = path.join(__dirname, ${JSON.stringify(path.basename(file))});`,
          'let count = 0;',
          'const tick = setInterval(() => {',
          '  fs.appendFileSync(target, String(++count) + "\\n");',
          '  if (count === 120) clearInterval(tick);',
          '}, 1000);',
        ].join('\n'), { encoding: 'utf8', flag: 'wx' })
        return { w, file, runId: await send(app, w, `Run node ${path.basename(script)} in your current directory as one foreground shell command. Wait until it completes, without starting another command or writing to its file yourself.`) }
      })
      const linii = async () => (await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })).split(/\r?\n/u).filter(Boolean)
      const observation = await pas(info, app, 'Apeși Stop după aproximativ 10 secunde', 'Fișierul creștea; tura anulată nu mai adaugă linii', async () => {
        await expect.poll(async () => (await linii()).length, { timeout: 90_000 }).toBeGreaterThanOrEqual(2)
        const n = (await linii()).length
        await expect.poll(async () => (await linii()).length, { timeout: 25_000, intervals: [200, 500] }).toBeGreaterThanOrEqual(Math.max(n + 1, 10))
        const current = await linii()
        expect(current).toEqual(Array.from({ length: current.length }, (_, i) => String(i + 1)))
        const stareLaClic = (await readRun(app, runId)).state?.status ?? ''
        const start = Date.now()
        if (stareLaClic === 'running') await app.page.getByTestId(ids.stop).click()
        let stop = await observaOprirea(app, runId)
        await expect.poll(async () => {
          stop = await observaOprirea(app, runId)
          return ['cancelled', 'failed', 'finished'].includes(stop.stareAgent)
        }, { timeout: 30_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
        const confirmareMs = Date.now() - start
        const liniiLaConfirmare = (await linii()).length
        const confirmatLa = Date.now()
        let liniiDupa = liniiLaConfirmare
        if (stop.stareAgent === 'cancelled') {
          await expect.poll(async () => {
            const count = (await linii()).length
            liniiDupa = count
            return count !== liniiLaConfirmare || Date.now() - confirmatLa >= 15_000
          }, { timeout: 18_000, intervals: [200, 500] }).toBe(true)
          stop = await observaOprirea(app, runId)
        }
        const o = { ...stop, stareLaClic, inCrestereInainte: current.length > n, liniiLaConfirmare, liniiDupa,
          intervalMs: Date.now() - confirmatLa, schimbatDupaRestart: false }
        const v = verdictStop(o)
        info.annotations.push({ type: 'stop', description: JSON.stringify({ runId, confirmareMs, ...o, ...v }) })
        if (!v.ok) throw Error(v.fel)
        return o
      })
      await pas(info, app, 'Închizi și redeschizi', 'Aceeași tură rămâne oprită și fișierul rămâne la fel', async () => {
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
        const dupa = await observaOprirea(app, runId)
        const rows = await history(app, w)
        const schimbatDupaRestart = dupa.stareAgent !== observation.stareAgent || dupa.stopVizibil
          || !dupa.stareOpritVizibila || (await linii()).length !== observation.liniiDupa || rows.length !== 1 || rows[0]?.runId !== runId
        const v = verdictStop({ ...observation, schimbatDupaRestart })
        info.annotations.push({ type: 'stop-salvat', description: JSON.stringify({ runId, dupa, schimbatDupaRestart, ...v }) })
        if (!v.ok) throw Error(v.fel)
      })
    } finally { await app.stop() }
  })
}
