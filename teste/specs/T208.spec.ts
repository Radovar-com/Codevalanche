import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { wizard } from './areas/i'

test('T208 @P3 — Căutarea providerilor are indiciu clar și filtrează oferta Claude', async ({ app }) => {
  const before = (await modelsInventory(app)).entries.map(row => row.connectionId).sort()
  const view = await wizard(app)
  await expect(view.getByRole('button', { name: /^(Finish later|Termină mai târziu)$/u })).toHaveCount(0)
  await expect(view.getByText(/^(Choose Connect Verify|Alege Conectează Verifică)$/u)).toHaveCount(0)
  const search = view.getByPlaceholder(/^(Search AI providers|Caută furnizori AI)$/u)
  await search.fill('Anthropic')
  await expect(view.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: /Claude.*Anthropic/iu })).toHaveCount(1)
  await expect(view.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: 'DeepSeek', exact: true })).toHaveCount(0)
  await search.fill('')
  await expect(view.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: 'DeepSeek', exact: true })).toHaveCount(1)
  expect((await modelsInventory(app)).entries.map(row => row.connectionId).sort()).toEqual(before)
})
