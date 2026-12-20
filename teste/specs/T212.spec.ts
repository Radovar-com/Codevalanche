import { test, expect } from '../fixtures/installed'
import { seedBaseline, api } from '../lib/user-journeys'

test('T212 @P2 — Taburile proiectelor răspund la săgeți Home End cu identitatea corectă', async ({ app }) => {
  const [a, b] = (await seedBaseline(app)).projects
  for (const w of [a!, b!]) {
    await app.page.getByTestId('project-tab-home').click()
    await app.page.getByTestId('board-projects').getByRole('button', { name: w.name, exact: true }).click()
    await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', w.id)
  }
  const list = app.page.getByTestId('project-tab-bar').getByRole('tablist')
  const tabs = list.getByRole('tab')
  await expect(list.locator('[role="tab"][tabindex="0"]')).toHaveCount(1)
  const first = tabs.first(), last = tabs.last()
  await last.focus(); await last.press('Home')
  await expect(first).toBeFocused(); await expect(first).toHaveAttribute('aria-selected', 'true')
  await first.press('End')
  await expect(last).toBeFocused(); await expect(last).toHaveAttribute('aria-selected', 'true')
  await last.press('ArrowLeft')
  const selected = list.locator('[role="tab"][aria-selected="true"]')
  await expect(selected).toBeFocused()
  await expect(list.locator('[role="tab"][tabindex="0"]')).toHaveCount(1)
  for (const w of [a!, b!]) expect((await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/files?path=${w.markerPath}`)).content).toBe(`PLAYLIST_${w.key.toUpperCase()}\n`)
})
