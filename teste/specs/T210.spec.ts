import { test, expect } from '../fixtures/installed'
import { modelsInventory } from '../lib/user-journeys'
import { requireDedicatedAnthropic, settings } from './areas/i'

test('T210 @P2 — Conexiunea Claude key dedicată rămâne API key după restart', async ({ app }) => {
  const connection = await requireDedicatedAnthropic(app)
  expect(connection.configurationRevision).not.toBeNull()
  await app.restart()
  const after = (await modelsInventory(app, 'fresh')).entries.find(row => row.connectionId === connection.connectionId)!
  expect(after.kind).toBe('api_key'); expect(after.method).toBe('api_key')
  expect(after.configurationRevision).toBe(connection.configurationRevision)
  expect(after.stateVector.credential.saved.state).toBe('saved')
  await settings(app)
  await app.page.getByTestId('ai-connections-nav').locator(`button[data-connection-id=${JSON.stringify(connection.connectionId)}]`).click()
  const details = app.page.getByTestId('ai-connection-primary-status')
  await expect(details).toContainText(/API key|Cheie API/u)
  await expect(details).not.toContainText(/Official sign-in|Autentificare oficială/u)
})
