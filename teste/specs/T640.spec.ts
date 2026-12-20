import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T640 @P2 @f:setari.document — Un bloc de setări care nu e obiect (power: \"da\") e refuzat', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T640', s => ({ ...s, power: 'da' }), [400], /power must be an object|invalid/u, false)
  await expectUnchangedAfterRestart(app, before)
})
