import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import path from 'node:path'
import { approveOnce, expectFile, finish, freshConversation, ids, openConversation, ownedPath, selectPermission, send } from '../lib/user-journeys'
import { expectLocalIds, useLocal } from './areas/z-local'
import { chooseFakeModel, fakeModel, writeFile } from './areas/z-model-fals'

test('T708 @P2 @f:local.ca-agent @f:perm.intreaba — Model local ca agent, Întreabă: fișierul nu apare înainte de Permite, apare exact după', async ({ app }) => {
  const content = 'Aprobat T708\n'
  const w = await freshConversation(app, 'claude-code', 'T708')
  const fake = await fakeModel('T708', writeFile('t708-local.txt', content, 'Gata T708', w.rootDir))
  try {
    await useLocal(app, 'lmstudio', `${fake.base}/v1`)
    await expectLocalIds(app, 'lmstudio', [fake.modelId])
    await openConversation(app, w)
    await chooseFakeModel(app, fake)
    await selectPermission(app, 'claude-code', 'ask')
    const runId = await send(app, w, 'Creează fișierul cerut.')
    await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible({ timeout: 90_000 })
    const file = await ownedPath(app, path.join(w.rootDir, 't708-local.txt'))
    await expect(fs.stat(file)).rejects.toThrow()
    await approveOnce(app, runId)
    await finish(app, runId, 'claude-code')
    await expectFile(app, w, 't708-local.txt', content)
  } finally { await fake.close() }
})
