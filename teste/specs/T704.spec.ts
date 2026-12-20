import { test, expect } from '../fixtures/installed'
import { finish, freshConversation, ids, openConversation, selectPermission, send } from '../lib/user-journeys'
import { evidence } from './areas/z-comun'
import { expectLocalIds, useLocal } from './areas/z-local'
import { answer, chooseFakeModel, fakeModel } from './areas/z-model-fals'

test('T704 @P2 @f:local.conversatie — Conversație cu un model local: răspunsul exact, cu diacritice, vine de la serverul local, nu din cloud', async ({ app }, info) => {
  const reply = 'Bună! Răspunsul local T704: ăîșț ĂÎȘȚ 🙂'
  const fake = await fakeModel('T704', answer(reply))
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    const w = await freshConversation(app, 'claude-code', 'T704')
    await openConversation(app, w)
    await chooseFakeModel(app, fake)
    await selectPermission(app, 'claude-code', 'full')
    const runId = await send(app, w, 'Salută-mă scurt.')
    const run = await finish(app, runId, 'claude-code')
    await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toContainText(reply)
    expect(fake.turns.some(t => t.model.includes(fake.modelId)), 'Cererea trebuie să ajungă la modelul local ales.').toBe(true)
    await evidence(info, 'model', { choice: run.state?.engine?.modelChoice, turns: fake.turns.length })
    expect(JSON.stringify(run.state?.engine?.modelChoice ?? {})).toContain(fake.modelId)
  } finally { await fake.close() }
})
