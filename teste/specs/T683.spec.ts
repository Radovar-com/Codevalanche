import { test, expect } from '../fixtures/installed'
import { tryName } from './areas/z-misiuni'

test('T683 @P2 @f:misiuni.validare-nume — 121 de caractere cu diacritice: refuzat local, nimic creat', async ({ app }, info) => {
  const result = await tryName(app, info, 'ș'.repeat(121))
  expect(result.outcome).toBe('refuzat')
  await expect(app.page.getByTestId('new-hub-dialog')).toBeVisible()
})
