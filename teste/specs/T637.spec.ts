import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T637 @P2 @f:setari.document — Ordinea furnizorilor cu dubluri e refuzată', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T637', s => ({ ...s, providerOrder: ['codex', 'codex'] }), [400], /providerOrder/u, false)
  await expectUnchangedAfterRestart(app, before)
})
