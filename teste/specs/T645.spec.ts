import { test, expect } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T645 @P2 @f:setari.general @f:setari.document — Formatul orei 24h rămâne după restart; o limbă inventată nu se salvează', async ({ app }, info) => {
  const { after } = await writeChange(app, patchBlock('localization', { timeFormat: '24-hour' }))
  expect(after.settings.localization.timeFormat).toBe('24-hour')
  await expectCorrected(app, info, 'localization', { uiLocale: 'xx-YY' }, { uiLocale: 'system' })
  await expectCorrected(app, info, 'localization', { timeFormat: '25-hour' }, { timeFormat: 'system' })
  await writeChange(app, patchBlock('localization', { timeFormat: '24-hour' }))
  await expectPersisted(app, 'localization', { timeFormat: '24-hour' })
})
