import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T611 @P2 @f:setari.retete @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Rețete se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'recipes')
})
