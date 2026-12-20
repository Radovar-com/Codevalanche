import { test, expect } from '../fixtures/installed'
import { codeOf } from './areas/z-comun'
import { patchBlock, putSettings, readSettings } from './areas/z-setari'

test('T631 @P2 @f:setari.document @f:pornire.restart-persistenta — Două ferestre scriu din aceeași revizie: prima câștigă, a doua primește conflict', async ({ app }) => {
  const base = await readSettings(app)
  const first = await putSettings(app, patchBlock('power', { keepAwakeDuringActiveTasks: true })(base.settings), base.revision)
  expect(first.status).toBe(200)
  const second = await putSettings(app, patchBlock('diff', { ignoreWhitespaceByDefault: true })(base.settings), base.revision)
  expect(second.status).toBe(409)
  expect(codeOf(second.data)).toBe('settings_revision_conflict')
  await app.restart()
  const after = await readSettings(app)
  expect(after.settings.power.keepAwakeDuringActiveTasks).toBe(true)
  expect(after.settings.diff.ignoreWhitespaceByDefault).toBe(base.settings.diff?.ignoreWhitespaceByDefault ?? false)
})
