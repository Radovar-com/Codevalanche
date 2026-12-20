import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T636 @P2 @f:setari.document — Politică de rutare necunoscută e refuzată', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T636', s => ({ ...s, routingPolicy: 'fastest' }), [400], /routingPolicy/u, false)
  await expectUnchangedAfterRestart(app, before)
})
