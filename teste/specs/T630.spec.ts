import { test, expect } from '../fixtures/installed'
import { codeOf, evidence } from './areas/z-comun'
import { expectUnchangedAfterRestart, patchBlock, putSettings, readSettings } from './areas/z-setari'

test('T630 @P2 @f:setari.document — O salvare cu revizie veche e refuzată cu conflict și nu schimbă nimic', async ({ app }, info) => {
  const before = await readSettings(app)
  const stale = before.revision + '-veche'
  const r = await putSettings(app, patchBlock('diff', { ignoreWhitespaceByDefault: !before.settings.diff?.ignoreWhitespaceByDefault })(before.settings), stale)
  await evidence(info, 'conflict', { status: r.status, error: codeOf(r.data) })
  expect(r.status).toBe(409)
  expect(codeOf(r.data)).toBe('settings_revision_conflict')
  await expectUnchangedAfterRestart(app, before)
})
