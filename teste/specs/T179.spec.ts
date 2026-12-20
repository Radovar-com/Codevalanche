import { test } from '../fixtures/installed'
import { chooseDark, inspectScreens, languagePrerequisites, setLanguage } from './areas/g'

languagePrerequisites()
test('T179 @P2 — Contrastul textului în tema întunecată se măsoară pe patru ecrane reale', async ({ app }, info) => {
  test.setTimeout(180_000)
  await app.page.setViewportSize({ width: 1280, height: 800 })
  await setLanguage(app, 'en')
  await chooseDark(app, 'en')
  await inspectScreens(app, info, 'en', 'dark-contrast', true, true)
})
