import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { wizard } from './areas/i'

test('T209 @P2 — Detectarea formatului Anthropic controlează Save fără să trimită cheia falsă', async ({ app }) => {
  const before = (await modelsInventory(app)).entries.map(row => row.connectionId).sort()
  const view = await wizard(app)
  const form = view.getByTestId('ai-connection-paste-key')
  // Public synthetic string only; never replace with a real credential: trace records action arguments.
  await form.locator('input[type="password"]').fill('sk-ant-PLAYLIST_T209_NOT_A_REAL_KEY')
  await expect(form.locator('#ai-connection-key-recognition')).toContainText(/Anthropic|Claude/u)
  await expect(form.getByRole('button', { name: /^(Save|Salvează)$/u })).toBeEnabled()
  await form.locator('input[type="password"]').fill('PLAYLIST_T209_UNKNOWN_FORMAT')
  await expect(form.getByRole('button', { name: /^(Save|Salvează)$/u })).toHaveCount(0)
  await expect(form.locator('#ai-connection-key-recognition')).toContainText(/Choose|alege/iu)
  expect((await modelsInventory(app)).entries.map(row => row.connectionId).sort()).toEqual(before)
})
