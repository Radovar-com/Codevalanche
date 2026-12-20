import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, browserTab, expectLive, ids, stopServer } from './areas/f'

previewPrerequisites()
test('T148 @P2 — Închiderea tabului Browser permite redeschiderea aceluiași server', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startServer(app, 'codex', 'T148')
  const tab = browserTab(app, server)
  await expect(tab).toHaveCount(1)
  // Real close button has an accessible name, but no dedicated data-testid.
  await tab.getByRole('button', { name: /^(Close tab:|Închide fila:)/u }).click()
  await expect(tab).toHaveCount(0)
  await expect(app.page.getByTestId(ids.previewFrame)).not.toBeVisible()
  await expectLive(app, server, false)
  await app.page.getByTestId('codevalanche-browser-new-tab').click()
  await app.page.getByTestId('codevalanche-browser-new-tab-menu-preview').click()
  await expectLive(app, server)
  await expect(browserTab(app, server)).toHaveCount(1)
  await stopServer(app, server)
})
