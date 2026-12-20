import { test, expect } from '../fixtures/installed'
import { composerInput, freshConversation, ids, openConversation, readRun, selectPermission, send } from '../lib/user-journeys'
import { expectNoRawText } from './areas/z-comun'
import { expectLocalIds, useLocal } from './areas/z-local'
import { answer, chooseFakeModel, fakeModel } from './areas/z-model-fals'

test('T705 @P2 @f:local.conversatie @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local cade în mijlocul răspunsului: tura se încheie, mesaj în cuvinte, composerul merge din nou', async ({ app }) => {
  const fake = await fakeModel('T705', () => ({ cut: 'Încep să răspund și apoi serverul cade brusc' }))
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    const w = await freshConversation(app, 'claude-code', 'T705')
    await openConversation(app, w)
    await chooseFakeModel(app, fake)
    await selectPermission(app, 'claude-code', 'full')
    const runId = await send(app, w, 'Spune ceva lung.')
    await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 150_000, intervals: [500, 1000, 2000] })
      .toMatch(/^(finished|failed|interrupted|cancelled)$/u)
    await expect(app.page.getByTestId(ids.stop)).toHaveCount(0)
    await expectNoRawText(app.page.getByTestId(ids.assistantMessage).last(), 'Mesajul după căderea serverului')
    fake.script(answer('Am revenit T705.'))
    await expect(composerInput(app)).toBeEditable()
    const second = await send(app, w, 'Mai ești acolo?')
    await expect.poll(async () => (await readRun(app, second)).state?.status, { timeout: 150_000 }).toBe('finished')
    await expect(app.page.getByTestId(ids.assistantBody).last()).toContainText('Am revenit T705.')
  } finally { await fake.close() }
})
