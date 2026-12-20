import { test } from '../fixtures/installed'
import { chooseDark, inspectScreens, languagePrerequisites, setLanguage } from './areas/g'

languagePrerequisites()
test('T180 @P3 — Tema întunecată la 960×720 păstrează etichetele germane și arabe fără tăiere', async ({ app }, info) => {
  test.setTimeout(240_000)
  await app.page.setViewportSize({ width: 960, height: 720 })
  await setLanguage(app, 'de')
  await chooseDark(app, 'de')
  await inspectScreens(app, info, 'de', 'narrow-ltr', false, true)
  await setLanguage(app, 'ar')
  await inspectScreens(app, info, 'ar', 'narrow-rtl', false, true)
})
