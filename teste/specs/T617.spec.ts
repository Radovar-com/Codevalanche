import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T617 @P2 @f:setari.browser @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Browser se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'browser')
})
