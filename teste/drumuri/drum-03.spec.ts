import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { enterGuest, ids, readRun, openConversation } from '../lib/user-journeys.ts'
import { exactReply, interrupted, report } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

// Drumul 3: oprești și reiei. Stop în mijlocul lucrului, mesaj nou; apoi închizi aplicația în timpul lucrului
// și o redeschizi: conversația e la loc și lucrul continuă.
test('Drum 3 — opresc, scriu din nou, închid în timpul lucrului și revin (Codex)', async ({}, info) => {
  test.setTimeout(12 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const first = await pas(info, app, 'Dai o sarcină lungă', 'Agentul scrie, răspunsul crește pe ecran', () => interrupted(app, 'codex', 'D3A'))
    await pas(info, app, 'Apeși Stop', 'Tura se oprește, butonul Stop dispare, textul scris rămâne', async () => {
      await app.page.getByTestId(ids.stop).click()
      await expect.poll(async () => (await readRun(app, first.runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
      await expect(app.page.getByTestId(ids.stop)).not.toBeVisible()
    })
    await pas(info, app, 'Trimiți un mesaj nou', 'Agentul răspunde exact', () => exactReply(app, first.w, 'codex', 'DUPA_STOP_D3'))
    const second = await pas(info, app, 'Dai din nou o sarcină lungă', 'Agentul lucrează', () => interrupted(app, 'codex', 'D3B'))
    await pas(info, app, 'Închizi aplicația în timpul lucrului și o redeschizi', 'Aplicația pornește din nou', async () => {
      await app.restart()
      await enterGuest(app)
      await openConversation(app, second.w)
    })
    await pas(info, app, 'Conversația e la loc', 'Textul scris înainte de închidere e pe ecran', async () => {
      // Ce vede omul: textul de dinainte de închidere e în conversație.
      await expect(app.page.getByTestId(ids.assistantMessage).filter({ hasText: second.marker }).first()).toBeVisible({ timeout: 30_000 })
      const rows = await report(app, second.w)
      return { inRaport: rows.some(row => row.body.includes(second.marker)), feluri: [...new Set(rows.map(row => row.kind))] }
    })
    await pas(info, app, 'Lucrul continuă', 'Tura continuă singură sau aplicația oferă Continuă, iar agentul lucrează din nou', async () => {
      const status = (await readRun(app, second.runId)).state?.status
      if (status === 'running') return
      const resume = app.page.getByTestId('codevalanche-session-recovery-continue')
      await expect(resume, `Tura era „${status}” după redeschidere și nu apare Continuă.`).toBeVisible({ timeout: 30_000 })
      await resume.click()
      await expect(app.page.getByTestId(ids.stop)).toBeVisible({ timeout: 60_000 })
    })
  } finally { await app.stop() }
})
