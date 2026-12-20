import { test, expect } from '../fixtures/installed'
import { expectFile, finish, freshConversation, openConversation, selectPermission, send } from '../lib/user-journeys'
import { evidence } from './areas/z-comun'
import { expectLocalIds, useLocal } from './areas/z-local'
import { chooseFakeModel, fakeModel, writeFile } from './areas/z-model-fals'

test('T707 @P2 @f:local.ca-agent @f:perm.acces-complet — Model local ca agent, Acces complet: creează fișierul exact, fără aprobare', async ({ app }, info) => {
  const content = 'Fișier scris de modelul local T707 ăîșț\n'
  const w = await freshConversation(app, 'claude-code', 'T707')
  const fake = await fakeModel('T707', writeFile('t707-local.txt', content, 'Gata T707', w.rootDir))
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    await openConversation(app, w)
    await chooseFakeModel(app, fake)
    await selectPermission(app, 'claude-code', 'full')
    const runId = await send(app, w, 'Creează fișierul cerut.')
    await finish(app, runId, 'claude-code')
    await expectFile(app, w, 't707-local.txt', content)
    await evidence(info, 'ture', fake.turns.map(t => ({ tools: t.tools.length, messages: t.messages.length })))
    expect(fake.turns.length, 'O tură pentru unealtă și una pentru confirmare.').toBeGreaterThanOrEqual(2)
  } finally { await fake.close() }
})
