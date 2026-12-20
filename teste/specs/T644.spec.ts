import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T644 @P3 @f:setari.document — Listă de modele ascunse cu text gol e refuzată', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T644', s => ({ ...s, providers: s.providers.map((p: any, i: number) => i === 0 ? { ...p, hiddenModelIds: [''] } : p) }), [400], /hiddenModelIds|invalid/u, false)
  await expectUnchangedAfterRestart(app, before)
})
