import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T634 @P2 @f:setari.document — Document fără lista de furnizori e refuzat', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T634', s => { const { providers, ...rest } = s; void providers; return rest }, [400], /invalid_codevalanche_desktop_settings_shape|providers/u, false)
  await expectUnchangedAfterRestart(app, before)
})
