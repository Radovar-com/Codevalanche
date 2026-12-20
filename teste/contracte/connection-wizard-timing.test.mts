import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { installConnectionWizardTiming } from '../specs/helpers/connection-wizard-timing.ts'

test('the Add connection timing probe starts when a late-mounted button is actually clicked', async (t) => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<main><button data-testid="other">Other</button></main>')
  await page.evaluate(installConnectionWizardTiming)
  await page.getByTestId('other').click()
  assert.equal(await page.evaluate(() => (window as any).__playlistIWizardTiming.started), 0)
  await page.evaluate(() => {
    const add = document.createElement('button')
    add.dataset.testid = 'settings-ai-add'
    add.textContent = 'Add connection'
    add.addEventListener('click', () => {
      const offers = document.createElement('section')
      offers.dataset.testid = 'ai-connection-offer-group-api_key'
      offers.append(document.createElement('button'))
      document.body.append(offers)
    })
    document.querySelector('main')!.append(add)
  })
  await page.getByTestId('settings-ai-add').click()
  await page.waitForFunction(() => (window as any).__playlistIWizardTiming.ready > 0)
  const timing = await page.evaluate(() => (window as any).__playlistIWizardTiming)
  assert.ok(timing.started > 0)
  assert.ok(timing.ready >= timing.started)
})
