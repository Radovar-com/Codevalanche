import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection, patchBlock, writeChange } from './areas/z-setari'
import { btn, flip, flipFast, L, powerStatus, reopen, sw } from './areas/z-setari-ui'

const AWAKE = L('Keep this PC awake during active tasks', 'Ține acest computer treaz în timpul sarcinilor active')
const read = (s: Record<string, any>) => s.power?.keepAwakeDuringActiveTasks

test('T720 @P2 @f:setari.energie — Performance & Power: switch-ul se salvează din interfață și rămâne după restart; capacul și butonul Windows sunt afișate curat', async ({ app }) => {
  await writeChange(app, patchBlock('power', { keepAwakeDuringActiveTasks: false }))
  let scope = await openSection(app, 'power')
  const status = await powerStatus(app)
  test.skip(status?.authorityAvailable !== true, 'Acest PC nu poate ține sistemul treaz (switch-ul e explicat ca indisponibil).')
  expect(await flip(app, scope, AWAKE, read)).toBe(true)
  await flipFast(app, scope, AWAKE, read, 5) // 5 apăsări rapide → opus față de pornit = oprit
  expect(await flip(app, scope, AWAKE, read)).toBe(true)
  scope = await reopen(app, 'power')
  await expect(sw(scope, AWAKE)).toHaveAttribute('aria-checked', 'true')
  const lid = scope.getByTestId('codevalanche-power-lid-policy')
  await expect(lid).toBeVisible()
  expect((await lid.innerText()).trim().length).toBeGreaterThan(2)
  await expectNoRawText(lid, 'politica capacului')
  // Butonul deschide aplicația Setări din Windows; nu îl apăsăm ca să nu lăsăm ferestre deschise pe PC.
  await expect(btn(scope, L('Open Windows power settings', 'Deschide setările de alimentare Windows'))).toBeEnabled()
})
