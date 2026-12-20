import { test, expect } from '../fixtures/installed'
import { finish, freshConversation, openConversation, selectPermission, send } from '../lib/user-journeys'
import { patchBlock, writeChange } from './areas/z-setari'
import { powerStatus } from './areas/z-setari-ui'
import { expectLocalIds, useLocal } from './areas/z-local'
import { chooseFakeModel, fakeModel } from './areas/z-model-fals'

test('T721 @P2 @f:setari.energie @f:local.conversatie — „Ține PC-ul treaz”: pornit, PC-ul e ținut treaz doar cât lucrează agentul; oprit, nu e ținut deloc', async ({ app }) => {
  test.setTimeout(300_000)
  test.skip((await powerStatus(app))?.authorityAvailable !== true, 'Acest PC nu poate ține sistemul treaz.')
  const fake = await fakeModel('T721', () => ({ delay: 12_000, then: { text: 'Gata T721' } }))
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    const w = await freshConversation(app, 'claude-code', 'T721')
    for (const keep of [true, false]) {
      await writeChange(app, patchBlock('power', { keepAwakeDuringActiveTasks: keep }))
      await openConversation(app, w)
      await chooseFakeModel(app, fake)
      await selectPermission(app, 'claude-code', 'full')
      const runId = await send(app, w, `Răspunde după o pauză (${keep}).`)
      await expect.poll(async () => (await powerStatus(app))?.activeTaskCount ?? 0, { timeout: 10_000 }).toBeGreaterThan(0)
      await expect.poll(async () => (await powerStatus(app))?.status?.held === true, { timeout: 10_000, message: `held în timpul turei, keepAwake=${keep}` }).toBe(keep)
      await finish(app, runId, 'claude-code')
      await expect.poll(async () => (await powerStatus(app))?.status?.held === true, { timeout: 15_000, message: 'După tură PC-ul nu mai e ținut treaz.' }).toBe(false)
    }
  } finally { await fake.close() }
})
