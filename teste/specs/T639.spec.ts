import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T639 @P2 @f:setari.document — Furnizor necunoscut pornit e refuzat', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T639', s => ({ ...s, providers: [...s.providers, { providerId: 'furnizor-inventat', enabled: true }] }), [400], /Unknown providerId|invalid_codevalanche_desktop_settings_shape|provider/u, false)
  await expectUnchangedAfterRestart(app, before)
})
