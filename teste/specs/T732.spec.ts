import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection, readSettings } from './areas/z-setari'
import { reopen, waitSetting } from './areas/z-setari-ui'

test('T732 @P2 @f:setari.profil — Profile: Editează / Salvează / Anulează; numele are cel mult 48 de caractere, handle-ul e curățat; rămâne după restart', async ({ app }) => {
  let scope = await openSection(app, 'profile')
  await scope.getByTestId('codevalanche-profile-edit').click()
  const name = scope.getByTestId('codevalanche-profile-name-input')
  const handle = scope.getByTestId('codevalanche-profile-handle-input')
  const save = scope.getByTestId('codevalanche-profile-save')
  await expect(save, 'Fără schimbare, Salvează nu e activ.').toBeDisabled()
  // Anulează aruncă ciorna.
  const oldName = await name.inputValue()
  await name.fill('Ciornă T732 de aruncat')
  await scope.getByTestId('codevalanche-profile-cancel').click()
  await expect(scope.getByTestId('codevalanche-profile-name')).toHaveText(oldName)
  expect((await readSettings(app)).settings.profile?.fullName ?? '').not.toBe('Ciornă T732 de aruncat')
  // Limite și curățare.
  await scope.getByTestId('codevalanche-profile-edit').click()
  await name.fill('Ă'.repeat(60))
  await expect(name).toHaveValue('Ă'.repeat(48))
  await expect(scope.getByText('48 / 48')).toBeVisible()
  await name.fill('Maintainer Testare ăîșț 🙂')
  await handle.fill('@Ion Popescu_7!')
  await save.click()
  await waitSetting(app, s => s.profile?.fullName, 'Maintainer Testare ăîșț 🙂', 'Numele salvat exact.')
  await waitSetting(app, s => s.profile?.handle, '@ionpopescu_7', 'Handle-ul curățat: litere mici, cifre, _ și @ în față.')
  await expect(scope.getByTestId('codevalanche-profile-name')).toHaveText('Maintainer Testare ăîșț 🙂')
  await expect(scope.getByTestId('codevalanche-profile-handle')).toHaveText('@ionpopescu_7')
  // Handle doar din semne interzise → valoarea implicită, nu gol.
  await scope.getByTestId('codevalanche-profile-edit').click()
  await handle.fill('@!!! ###')
  await save.click()
  await expect.poll(async () => (await readSettings(app)).settings.profile?.handle).toMatch(/^(@codevalanche|)$/u)
  await expectNoRawText(scope, 'Profile după salvare')
  scope = await reopen(app, 'profile')
  await expect(scope.getByTestId('codevalanche-profile-name')).toHaveText('Maintainer Testare ăîșț 🙂')
})
