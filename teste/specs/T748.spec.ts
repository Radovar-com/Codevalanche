import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { ERROR_CODE, L, reopen, sw } from './areas/z-setari-ui'

const SYNC = L('Keep imports in sync', 'Păstrează importurile sincronizate')

test('T748 @P3 @f:setari.import — Import: aplicațiile detectate sunt afișate curat, „Păstrează sincronizat” se schimbă și rămâne după restart, nicio stare nu arată coduri de eroare', async ({ app }) => {
  let scope = await openSection(app, 'import')
  await expect(scope.getByTestId('codevalanche-settings-section-skeleton')).toHaveCount(0, { timeout: 30_000 })
  await expectNoRawText(scope, 'Import')
  expect(await scope.innerText()).not.toMatch(ERROR_CODE)
  const sync = sw(scope, SYNC)
  if (await sync.count() && await sync.isEnabled()) {
    const before = await sync.getAttribute('aria-checked')
    await sync.click()
    await expect(sync).not.toHaveAttribute('aria-checked', String(before), { timeout: 15_000 })
    scope = await reopen(app, 'import')
    await expect(sw(scope, SYNC)).not.toHaveAttribute('aria-checked', String(before))
    await sw(scope, SYNC).click()
    await expect(sw(scope, SYNC)).toHaveAttribute('aria-checked', String(before), { timeout: 15_000 })
  }
  // Nu apăsăm „Importă toate”: ar aduce în profilul de test conversațiile reale din Codex/Claude de pe acest PC.
})
