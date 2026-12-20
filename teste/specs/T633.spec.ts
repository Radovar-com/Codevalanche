import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T633 @P2 @f:setari.document — Versiune de schemă necunoscută (2.0.0) e refuzată', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T633', s => ({ ...s, schemaVersion: '2.0.0' }), [400], /invalid_codevalanche_desktop_settings_shape|schemaVersion/u, false)
  await expectUnchangedAfterRestart(app, before)
})
