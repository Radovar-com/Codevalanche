import { test, expect } from '../fixtures/installed'
import { freshConversation, ids, openConversation, readRun, selectPermission, send } from '../lib/user-journeys'
import { evidence, expectNoRawText } from './areas/z-comun'
import { expectLocalIds, useLocal } from './areas/z-local'
import { answer, chooseFakeModel, fakeModel } from './areas/z-model-fals'

test('T706 @P2 @f:local.conversatie @f:local.server-defect @f:ui.fara-coduri-brute — Server local fără protocolul cerut: refuz clar, fără trecere ascunsă la un model din cloud', async ({ app }, info) => {
  const fake = await fakeModel('T706', answer('nu trebuie să ajungă aici'), { messages: false })
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    const w = await freshConversation(app, 'claude-code', 'T706')
    await openConversation(app, w)
    await chooseFakeModel(app, fake)
    await selectPermission(app, 'claude-code', 'full')
    const before = await app.page.getByTestId(ids.assistantMessage).count()
    let runId = ''
    try { runId = await send(app, w, 'Salut.') } catch { /* refuz înainte de pornirea turei: acceptat */ }
    if (runId) {
      await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 120_000 }).toMatch(/^(failed|interrupted|cancelled)$/u)
      const run = await readRun(app, runId)
      await evidence(info, 'tura', { status: run.state?.status, choice: run.state?.engine?.modelChoice })
      expect(JSON.stringify(run.state?.engine?.modelChoice ?? {}), 'Nu are voie să ruleze alt model.').toContain(fake.modelId)
    }
    expect(fake.turns, 'Serverul nu are /v1/messages, deci nicio tură nu a putut ajunge la el.').toHaveLength(0)
    const visible = app.page.getByRole('alert').or(app.page.getByTestId(ids.assistantMessage).nth(before)).first()
    await expect(visible).toBeVisible({ timeout: 30_000 })
    await expectNoRawText(visible, 'Refuzul serverului local')
  } finally { await fake.close() }
})
