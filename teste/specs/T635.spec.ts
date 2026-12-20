import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T635 @P2 @f:setari.document — Șapte modele favorite (limita e șase) sunt refuzate', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T635', s => ({ ...s, modelFavorites: { version: 1, items: Array.from({ length: 7 }, (_, i) => ({ ...(s.modelFavorites?.items?.[0] ?? { modelId: 'codex:gpt-6-sol' }), slotId: 'slot-' + i })) } }), [400], /invalid_codevalanche_desktop_settings_shape|modelFavorites/u, false)
  await expectUnchangedAfterRestart(app, before)
})
