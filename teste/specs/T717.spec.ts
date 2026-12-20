import { test, expect } from '../fixtures/installed'
import { freshConversation, openConversation } from '../lib/user-journeys'
import { openSection } from './areas/z-setari'
import { flip, L, reopen, sw } from './areas/z-setari-ui'

const SHOW = L('Show the companion', 'Arată însoțitorul')
const enabled = (s: Record<string, any>) => s.companion?.enabled

test('T717 @P2 @f:setari.companion — Companion: Ascunde îl scoate de pe composer, rămâne ascuns după restart; Arată îl readuce', async ({ app }) => {
  let scope = await openSection(app, 'companion')
  if (await sw(scope, SHOW).getAttribute('aria-checked') !== 'true') await flip(app, scope, SHOW, enabled)
  expect(await flip(app, scope, SHOW, enabled)).toBe(false)
  // Ascuns înseamnă doar că dispare de pe composer: galeria rămâne folosibilă.
  await expect(scope.getByTestId('codevalanche-companion-gallery').getByRole('radio').first()).toBeEnabled()
  const w = await freshConversation(app, 'codex', 'T717')
  await openConversation(app, w)
  await expect(app.page.getByTestId('codevalanche-companion-pet')).toHaveCount(0)
  scope = await reopen(app, 'companion')
  await expect(sw(scope, SHOW)).toHaveAttribute('aria-checked', 'false')
  expect(await flip(app, scope, SHOW, enabled)).toBe(true)
  await openConversation(app, w)
  await expect(app.page.getByTestId('codevalanche-companion-pet')).toBeVisible({ timeout: 15_000 })
})
