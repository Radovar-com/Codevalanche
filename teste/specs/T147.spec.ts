import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, runMessage, expectLive, ids, stopServer } from './areas/f'

previewPrerequisites()
test('T147 @P2 — Ascunderea panoului Browser nu oprește serverul între ture', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'claude-code', 'T147')
  const toggle = app.page.getByTestId('codevalanche-pane-bar-browser')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect(app.page.getByTestId(ids.previewFrame)).not.toBeVisible()
  await runMessage(app, server, 'claude-code', 'Reply PREVIEW_PANEL_HIDDEN_T147. Leave the existing managed server running unchanged; do not reopen the Browser pane.')
  await expectLive(app, server, false)
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expectLive(app, server)
  await stopServer(app, server)
})
