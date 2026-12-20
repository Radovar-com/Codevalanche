import { test, expect } from '../fixtures/installed'
import { api, ids, journey, writeTask } from '../lib/user-journeys'

test('T028 recuperarea sesiunii acceptă timpul observatorului după o tură reală', { tag: '@P2' }, async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'După o tură reală și restart, recuperarea sesiunii și interfața rămân funcționale.', async () => {
    await writeTask(app, 'codex', 'T028', 'recovery-time.txt')
    await app.restart()
    expect((await api(app, '/api/codevalanche-desktop/session-recovery')).ok).toBe(true)
    await expect(app.page.getByTestId(ids.sidebar)).toBeVisible({ timeout: 30_000 })
    return 'Recuperarea sesiunii a confirmat rezultatul valid și interfața s-a încărcat după restart.'
  })
})
