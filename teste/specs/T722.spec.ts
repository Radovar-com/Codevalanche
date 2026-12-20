import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { ACTIVITY_SWITCHES, activityPrefs, checkedState, reopen, sw } from './areas/z-setari-ui'

test('T722 @P2 @f:setari.activitate — Activity Inbox: toate cele 8 comutatoare se schimbă, se salvează și rămân după restart', async ({ app }) => {
  let scope = await openSection(app, 'activityInbox')
  await expect(scope.getByRole('switch')).toHaveCount(ACTIVITY_SWITCHES.length)
  const expected = new Map<string, boolean>()
  for (const s of ACTIVITY_SWITCHES) {
    const control = sw(scope, s.name)
    const before = await checkedState(control)
    await control.click()
    await expect(control).toHaveAttribute('aria-checked', String(!before))
    expected.set(s.name.source, !before)
    await expect.poll(async () => {
      const p = await activityPrefs(app)
      return s.id === null ? p?.panelDefaultOpen : p?.modules?.[s.id]
    }, { message: `Preferința ${s.id ?? 'panelDefaultOpen'} se salvează.` }).toBe(!before)
  }
  scope = await reopen(app, 'activityInbox')
  for (const s of ACTIVITY_SWITCHES) await expect(sw(scope, s.name)).toHaveAttribute('aria-checked', String(expected.get(s.name.source)))
  // Readucem totul cum era, ca testele următoare să pornească de la valorile implicite.
  for (const s of ACTIVITY_SWITCHES) await sw(scope, s.name).click()
})
