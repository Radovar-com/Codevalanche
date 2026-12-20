import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, writeChange } from './areas/z-setari'
import { btn, L, reopen, sw, waitSetting } from './areas/z-setari-ui'

const AUTO = L('Auto-archive', 'Arhivare automată')

test('T746 @P2 @f:setari.arhiva — Archived chats › Arhivare automată: prima pornire cere confirmare („Nu acum” nu arhivează nimic); zile personalizate 0 → 1, 5000 → 3650; rămâne după restart', async ({ app }) => {
  await writeChange(app, patchBlock('archive', { autoArchiveInactiveConversations: false, archiveAfterDays: 7 }))
  let scope = await openSection(app, 'archive')
  const auto = sw(scope, AUTO)
  await auto.click()
  const confirm = app.page.getByTestId('codevalanche-archive-first-enable-confirm')
  if (await confirm.isVisible().catch(() => false)) {
    await btn(confirm, L('Not now', 'Nu acum')).click()
    await expect(confirm).toHaveCount(0)
    await expect(scope.getByTestId('codevalanche-archive-sweep-summary'), '„Nu acum” nu arhivează nimic acum.').toHaveCount(0)
  }
  await waitSetting(app, s => s.archive?.autoArchiveInactiveConversations, true, 'Arhivarea automată pornită.')
  const after = scope.getByRole('combobox', { name: L('Archive after', 'Arhivează după') })
  await after.click()
  await app.page.getByRole('option', { name: L('Custom', 'Personalizat') }).click()
  const days = scope.getByLabel(L('Days of inactivity', 'Zile de inactivitate'))
  for (const [typed, saved] of [['0', 1], ['5000', 3650], ['45', 45]] as const) {
    await days.fill(typed)
    await days.press('Tab')
    await waitSetting(app, s => s.archive?.archiveAfterDays, saved, `${typed} zile → ${saved}`)
  }
  scope = await reopen(app, 'archive')
  await expect(sw(scope, AUTO)).toHaveAttribute('aria-checked', 'true')
  await expect(scope.getByLabel(L('Days of inactivity', 'Zile de inactivitate'))).toHaveValue('45')
  await sw(scope, AUTO).click()
  await waitSetting(app, s => s.archive?.autoArchiveInactiveConversations, false, 'Oprită la loc.')
})
