import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, expectLive, ids, stopServer } from './areas/f'

previewPrerequisites()
test('T149 @P2 — Reload în Browser recitește documentul fără altă lansare Preview', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startServer(app, 'claude-code', 'T149')
  const previousFrame = app.page.frameLocator(`[data-testid="${ids.previewFrame}"]`)
  await expect(previousFrame.locator('body')).toHaveText(server.marker)
  const navigation = app.page.waitForEvent('framenavigated', frame => frame.url() === server.identity.url || frame.url() === `${server.identity.url}/`)
  await app.page.getByTestId('codevalanche-browser-toolbar').getByRole('button', { name: /^(Refresh browser|Reîmprospătează browserul)$/u }).click()
  await navigation
  await expectLive(app, server)
  await stopServer(app, server)
})
