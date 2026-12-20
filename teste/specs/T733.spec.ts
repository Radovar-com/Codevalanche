import { test, expect } from '../fixtures/installed'
import { openSection, readSettings } from './areas/z-setari'
import { btn, L, Lpart, reopen, waitSetting } from './areas/z-setari-ui'

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('T733 @P2 @f:setari.profil — Profile: culoarea avatarului, fotografie bună / tip greșit / peste 750 KB, Elimină; poza rămâne după restart', async ({ app }) => {
  let scope = await openSection(app, 'profile')
  await scope.getByTestId('codevalanche-profile-edit').click()
  const file = scope.locator('input[type="file"]')
  // Tip greșit: refuzat în cuvinte clare, nimic salvat.
  await file.setInputFiles({ name: 'nu-e-poza.txt', mimeType: 'text/plain', buffer: Buffer.from('salut') })
  await expect(scope.getByTestId('codevalanche-profile-avatar-error')).toHaveText(L('Only PNG, JPEG, WebP, or GIF images are supported.', 'Sunt acceptate doar imagini PNG, JPEG, WebP sau GIF.'))
  // Peste 750 KB: refuzat.
  await file.setInputFiles({ name: 'mare.png', mimeType: 'image/png', buffer: Buffer.concat([PNG_1x1, Buffer.alloc(760_000)]) })
  await expect(scope.getByTestId('codevalanche-profile-avatar-error')).toHaveText(L('Choose an image smaller than 750 KB.', 'Alege o imagine mai mică de 750 KB.'))
  // Aceeași poză aleasă de două ori la rând trebuie să funcționeze (input-ul se golește după fiecare alegere).
  await file.setInputFiles({ name: 'buna.png', mimeType: 'image/png', buffer: PNG_1x1 })
  await file.setInputFiles({ name: 'buna.png', mimeType: 'image/png', buffer: PNG_1x1 })
  await expect(scope.getByTestId('codevalanche-profile-avatar-error')).toHaveCount(0)
  // Prima culoare din rând.
  const colors = scope.getByRole('button', { name: Lpart('avatar color', 'culoarea avatarului') })
  expect(await colors.count()).toBeGreaterThan(1)
  await colors.nth(1).click()
  await scope.getByTestId('codevalanche-profile-save').click()
  await waitSetting(app, s => String(s.profile?.avatarImageDataUrl ?? '').startsWith('data:image/png;base64,'), true, 'Poza e salvată.')
  const color = (await readSettings(app)).settings.profile?.avatarColorToken
  expect(color, 'Culoarea aleasă e salvată.').toBeTruthy()
  scope = await reopen(app, 'profile')
  expect(String((await readSettings(app)).settings.profile?.avatarImageDataUrl ?? '')).toMatch(/^data:image\/png;base64,/u)
  // Elimină poza → inițiale.
  await scope.getByTestId('codevalanche-profile-edit').click()
  await btn(scope, L('Remove', 'Elimină')).click()
  await scope.getByTestId('codevalanche-profile-save').click()
  await waitSetting(app, s => s.profile?.avatarUsesInitials === true || !s.profile?.avatarImageDataUrl, true, 'Poza eliminată, rămân inițialele.')
})
