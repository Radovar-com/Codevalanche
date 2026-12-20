import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { reopen, waitSetting } from './areas/z-setari-ui'

const PETS = ['crownling', 'drip', 'ember', 'hoot', 'boulder', 'sprout', 'stackbot', 'gremlin', 'nullghost']

test('T718 @P2 @f:setari.companion — Companion: fiecare din cei 9 se poate alege, mereu exact unul bifat, alegerea rămâne după restart', async ({ app }) => {
  const scope = await openSection(app, 'companion')
  const gallery = scope.getByTestId('codevalanche-companion-gallery')
  await expect(gallery.getByRole('radio')).toHaveCount(PETS.length) // fără personaj propriu salvat
  for (const pet of PETS) {
    await gallery.locator(`[data-companion-card="${pet}"]`).click()
    await expect(gallery.locator(`[data-companion-card="${pet}"]`)).toHaveAttribute('aria-checked', 'true')
    await expect(gallery.locator('[role="radio"][aria-checked="true"]')).toHaveCount(1)
    await waitSetting(app, s => s.companion?.petId, pet, `petId = ${pet}`)
  }
  // Același personaj apăsat de două ori nu deselectează și nu schimbă nimic.
  await gallery.locator('[data-companion-card="nullghost"]').dblclick()
  await expect(gallery.locator('[data-companion-card="nullghost"]')).toHaveAttribute('aria-checked', 'true')
  const again = await reopen(app, 'companion')
  await expect(again.getByTestId('codevalanche-companion-gallery').locator('[data-companion-card="nullghost"]')).toHaveAttribute('aria-checked', 'true')
  await expect(again.getByTestId('codevalanche-companion-preview')).toBeVisible()
})
