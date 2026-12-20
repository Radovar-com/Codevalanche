import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T603 @P2 @f:setari.aspect @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Aspect se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'appearance')
})
