import { test, expect } from '../fixtures/installed'
import { api } from '../lib/user-journeys'
import { settings } from './areas/i'

test('T215 @P2 — About arată versiunea concretă din release-history nativ', async ({ app }) => {
  const history = await api(app, '/api/codevalanche-desktop/release-history')
  expect(history.currentVersion).toMatch(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u)
  expect(history.entries.length).toBeGreaterThan(0)
  expect(history.error).toBeNull()
  await settings(app, 'about')
  await expect(app.page.getByText('v' + history.currentVersion, { exact: true })).toBeVisible()
  await expect(app.page.getByText('v…', { exact: true })).toHaveCount(0)
  await app.restart()
  expect((await api(app, '/api/codevalanche-desktop/release-history')).currentVersion).toBe(history.currentVersion)
})
