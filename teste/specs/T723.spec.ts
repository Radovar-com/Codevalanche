import { test, expect } from '../fixtures/installed'
import { enterGuest, freshConversation, openConversation } from '../lib/user-journeys'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { ACTIVITY_KEY, ACTIVITY_SWITCHES, activityPrefs, checkedState, sw } from './areas/z-setari-ui'

const panel = (app: any) => app.page.locator('#codevalanche-studio-activity-summary')

test('T723 @P2 @f:setari.activitate — Activity Inbox: „Deschide la pornire” chiar deschide panoul după restart; preferințe stricate pe disc nu strică pagina', async ({ app }) => {
  const w = await freshConversation(app, 'codex', 'T723')
  let scope = await openSection(app, 'activityInbox')
  const open = sw(scope, ACTIVITY_SWITCHES[0].name)
  if (!(await checkedState(open))) await open.click()
  await expect.poll(async () => (await activityPrefs(app))?.panelDefaultOpen).toBe(true)
  await app.restart(); await enterGuest(app)
  await openConversation(app, w)
  await expect(panel(app), 'Pornit: panoul Activitate se deschide singur o dată la pornire.').toHaveAttribute('aria-hidden', 'false', { timeout: 15_000 })
  scope = await openSection(app, 'activityInbox')
  await sw(scope, ACTIVITY_SWITCHES[0].name).click()
  await expect.poll(async () => (await activityPrefs(app))?.panelDefaultOpen).toBe(false)
  await app.restart(); await enterGuest(app)
  await openConversation(app, w)
  await expect(panel(app), 'Oprit: panoul rămâne închis.').toHaveAttribute('aria-hidden', 'true')
  // Caz limită: preferințe stricate (JSON invalid, tipuri greșite) → valori implicite, fără eroare.
  for (const bad of ['{nu e json', JSON.stringify({ schemaVersion: 99, panelDefaultOpen: 'da', modules: { repository: 'nu', necunoscut: true } })]) {
    await app.page.evaluate(([k, v]) => localStorage.setItem(k, v), [ACTIVITY_KEY, bad])
    await app.page.reload()
    scope = await openSection(app, 'activityInbox')
    await expect(scope.getByRole('switch')).toHaveCount(ACTIVITY_SWITCHES.length)
    await expect(sw(scope, ACTIVITY_SWITCHES[0].name), 'Valoarea stricată nu pornește deschiderea automată.').toHaveAttribute('aria-checked', 'false')
    await expectNoRawText(scope, 'Activity Inbox cu preferințe stricate')
  }
})
