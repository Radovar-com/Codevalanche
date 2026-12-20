import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T641 @P2 @f:setari.document — Corp care nu e obiect JSON (listă goală) e refuzat', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T641', () => '[]', [400], /invalid_codevalanche_desktop_settings_shape|invalid/u, true)
  await expectUnchangedAfterRestart(app, before)
})
