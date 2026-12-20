import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { wizard } from './areas/i'

test('T206 @P2 — Catalogul oferă Claude cu API key și formularul gol nu salvează conexiuni', async ({ app }) => {
  const before = (await modelsInventory(app)).entries.map(row => row.connectionId).sort()
  const view = await wizard(app)
  await view.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: /Claude.*(Anthropic|API)|Claude.*cheie/iu }).click()
  const another = view.getByRole('button', { name: /^(Add another account or key|Adaugă alt cont sau altă cheie)$/u })
  if (await another.isVisible()) await another.click()
  const secret = view.getByLabel(/^(API key|Cheie API)$/u)
  await expect(secret).toHaveAttribute('type', 'password')
  await expect(secret).toHaveValue('')
  await view.getByRole('button', { name: /^(Save|Salvează)$/u }).click()
  expect(await secret.evaluate((field: HTMLInputElement) => field.validity.valueMissing)).toBe(true)
  expect((await modelsInventory(app)).entries.map(row => row.connectionId).sort()).toEqual(before)
  await app.restart()
  expect((await modelsInventory(app)).entries.map(row => row.connectionId).sort()).toEqual(before)
})
