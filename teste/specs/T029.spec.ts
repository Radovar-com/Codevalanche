import { test, expect } from '../fixtures/installed'
import { api, ids, journey, writeTask } from '../lib/user-journeys'
import { readableAlerts } from '../lib/visible-alerts'

test('T029 rularea salvată se recuperează fără o rezervare a noului proces', { tag: '@P2' }, async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'După o tură încheiată și oprire normală, recuperarea în noul proces încarcă interfața fără eroare de rezervare.', async () => {
    const saved = await writeTask(app, 'codex', 'T029', 'recovery-owner.txt')
    await app.restart()
    expect((await api(app, '/api/codevalanche-desktop/session-recovery')).ok).toBe(true)
    await expect(app.page.getByTestId(ids.sidebar)).toBeVisible({ timeout: 30_000 })
    await expect(readableAlerts(app.page)).toHaveCount(0)
    await expect(app.page.getByTestId(ids.userMessage).filter({ hasText: saved.prompt })).toBeVisible()
    return 'Noul proces a încărcat recuperarea și mesajul salvat, fără a cere o rezervare privată a procesului vechi.'
  })
})
