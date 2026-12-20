import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, writeChange } from './areas/z-setari'
import { btn, ERROR_CODE, L, reopen } from './areas/z-setari-ui'
import type { JourneyApp } from '../lib/user-journeys'

async function deniedRules(app: JourneyApp, name: string): Promise<{ grantId: string }[]> {
  return app.page.evaluate(async (displayName) => {
    const d = (window as any).codevalancheDesktop
    if (typeof d?.computerUseStatus !== 'function') return []
    const snap = await d.computerUseStatus()
    return (snap?.rules ?? []).filter((r: any) => r.decision === 'deny' && r.displayName === displayName)
  }, name)
}

test('T750 @P2 @f:setari.computer-use — Computer Use › Aplicații refuzate: adaug o aplicație din listă, apare la refuzate și rămâne după restart; „Elimină” cere confirmare, „Anulează” o păstrează, confirmarea o scoate', async ({ app }) => {
  await writeChange(app, patchBlock('computerUse', { enabled: true }))
  let scope = await openSection(app, 'computerUse')
  const root = () => app.page.getByTestId('codevalanche-computer-use-settings')
  await expect(root().getByText(L('Reading native Computer Use status…', 'Se citește starea nativă pentru Utilizarea computerului…'))).toHaveCount(0, { timeout: 20_000 })
  const add = root().getByRole('combobox', { name: L('Add denied application', 'Adaugă aplicație refuzată') })
  test.skip(!(await add.isVisible().catch(() => false)) || await add.isDisabled(), 'Calculatorul nu oferă aplicații de refuzat (fără autoritate nativă sau listă goală).')

  let chosen = ''
  try {
    await add.click()
    const option = app.page.getByRole('option').first()
    chosen = ((await option.textContent()) ?? '').trim()
    expect(chosen, 'Opțiunea are un nume de aplicație, nu un id.').not.toMatch(/^[a-f0-9-]{16,}$|\\|\.exe$/iu)
    await option.click()
    const remove = () => root().getByRole('button', { name: new RegExp(`^(Remove|Elimină) ${chosen.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u') })
    await expect(remove(), 'Aplicația apare la refuzate.').toBeVisible({ timeout: 15_000 })
    await expect(root().getByText(L('No applications are denied.', 'Nicio aplicație nu este refuzată.'))).toHaveCount(0)
    await expect(root().getByRole('alert')).toHaveCount(0)
    await expect(root()).not.toContainText(ERROR_CODE)

    scope = await reopen(app, 'computerUse')
    await expect(remove(), 'Refuzul rămâne după restart.').toBeVisible({ timeout: 20_000 })

    await remove().click()
    const confirm = app.page.getByTestId('codevalanche-computer-use-remove-rule-confirm')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText(L('Remove this app rule?', 'Elimini regula pentru această aplicație?'))
    await expect(confirm).toContainText(chosen)
    await btn(confirm, L('Cancel', 'Anulează')).click()
    await expect(confirm).toHaveCount(0)
    await expect(remove(), '„Anulează” păstrează regula.').toBeVisible()

    await remove().click()
    await btn(app.page.getByTestId('codevalanche-computer-use-remove-rule-confirm'), L('Remove', 'Elimină')).click()
    await expect(remove(), 'Confirmarea scoate regula.').toHaveCount(0, { timeout: 15_000 })
    await expect(root().getByRole('alert')).toHaveCount(0)
    expect(await deniedRules(app, chosen), 'Nici calculatorul nu mai are regula.').toHaveLength(0)
  } finally {
    if (chosen) {
      await app.page.evaluate(async (displayName) => {
        const d = (window as any).codevalancheDesktop
        const snap = await d?.computerUseStatus?.()
        for (const r of snap?.rules ?? []) if (r.decision === 'deny' && r.displayName === displayName) await d.computerUseRevokeRule(r.grantId)
      }, chosen).catch(() => {})
    }
    await writeChange(app, patchBlock('computerUse', { enabled: false }))
  }
  void scope
})
