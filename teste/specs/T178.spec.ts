import { test, expect } from '../fixtures/installed'
import { chooseDark, durableTheme, inspectScreens, languagePrerequisites, setLanguage } from './areas/g'
import { enterGuest } from '../lib/user-journeys'

languagePrerequisites()
test('T178 @P2 — Tema întunecată rămâne identică în profil și după restartul EXE', async ({ app }, info) => {
  test.setTimeout(240_000)
  await app.page.setViewportSize({ width: 1280, height: 800 })
  await setLanguage(app, 'en')
  await chooseDark(app, 'en')
  const stored = await durableTheme(app)
  await inspectScreens(app, info, 'en', 'dark-before-restart', false, true)
  expect(await durableTheme(app)).toBe(stored)
  await app.restart()
  await app.page.setViewportSize({ width: 1280, height: 800 })
  await enterGuest(app)
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-mode', 'dark')
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', 'dark')
  expect(await durableTheme(app)).toBe(stored)
  await inspectScreens(app, info, 'en', 'dark-after-restart', false, true)
  expect(await durableTheme(app)).toBe(stored)
})
