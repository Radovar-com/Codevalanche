import { test, expect } from '../fixtures/installed'
import { setup, pasted, paste, mainInput, report, messages } from './areas/d'

test('T110 @P2 — Textul lipit lung revine integral în câmp, cu diacritice', async ({ app }) => {
  const w = await setup(app, 'T110')
  const text = pasted('T110')
  await paste(app, text)
  await app.page.getByTestId('studio-composer-pasted-text-show-in-field').click()
  await expect(mainInput(app)).toHaveValue(text)
  await expect(app.page.getByTestId('studio-composer-pasted-text-card')).toHaveCount(0)
  expect(messages(await report(app, w))).toHaveLength(0)
})
