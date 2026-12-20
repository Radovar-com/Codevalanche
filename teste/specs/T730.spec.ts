import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, L, Lpart } from './areas/z-setari-ui'

const SUBMIT = L('Submit feedback', 'Trimite feedback')
const LENGTH = L('Enter a description of 1–4,000 characters.', 'Scrie o descriere de 1–4.000 de caractere.')
const CONFIRM = L('Please review the description and confirm that you want to send it.', 'Recitește descrierea și confirmă că vrei s-o trimiți.')
const CATEGORIES: [RegExp, RegExp][] = [
  [L('Account or Provider', 'Cont sau furnizor'), Lpart('sign-in, account, billing', 'autentificare, cont, facturare')],
  [L('Local AI', 'AI locală'), Lpart('local model issue', 'problema modelului local')],
  [L('App performance or stability', 'Performanța sau stabilitatea aplicației'), Lpart('slow, stuck, frozen', 'lent, blocat, înghețat')],
  [L('Device connection', 'Conectarea dispozitivului'), Lpart('phone or device connection', 'conectare a telefonului')],
  [L('Feature Request', 'Solicitare de funcționalitate'), Lpart('feature you’d like', 'funcționalitatea dorită')],
  [L('Something Else', 'Altceva'), Lpart('Describe your feedback', 'Descrie feedbackul')],
]

/** Nu trimitem niciodată feedback real: fiecare clic pe Trimite de aici e refuzat înainte de trimitere. */
test('T730 @P2 @f:setari.feedback — Help: fiecare categorie își arată explicația; descriere goală, peste 4.000 de caractere sau fără bifă sunt refuzate în cuvinte clare', async ({ app }) => {
  const scope = await openSection(app, 'feedback')
  const type = scope.locator('#codevalanche-feedback-type')
  for (const [label, helper] of CATEGORIES) {
    await type.click()
    await app.page.getByRole('option', { name: label }).click()
    await expect(type).toContainText(label)
    await expect(scope.getByText(helper).first()).toBeVisible()
  }
  const description = scope.locator('#codevalanche-feedback-description')
  const consent = scope.getByRole('checkbox')
  await description.fill('')
  await btn(scope, SUBMIT).click()
  await expect(scope.getByRole('alert')).toHaveText(LENGTH)
  await description.fill('   \n\t ')
  await btn(scope, SUBMIT).click()
  await expect(scope.getByRole('alert'), 'Doar spații = descriere goală.').toHaveText(LENGTH)
  await description.fill('x'.repeat(4001))
  await consent.check()
  await btn(scope, SUBMIT).click()
  await expect(scope.getByRole('alert')).toHaveText(LENGTH)
  await description.fill('Test T730 ăîșț 🙂')
  await expect(consent, 'Schimbarea textului scoate bifa (trebuie reconfirmat).').not.toBeChecked()
  await btn(scope, SUBMIT).click()
  await expect(scope.getByRole('alert')).toHaveText(CONFIRM)
  await expect(description, 'Textul rămâne după refuz.').toHaveValue('Test T730 ăîșț 🙂')
  await expect(btn(scope, SUBMIT), 'Butonul nu e niciodată gri.').toBeEnabled()
  await expectNoRawText(scope, 'Help după refuzuri')
})
