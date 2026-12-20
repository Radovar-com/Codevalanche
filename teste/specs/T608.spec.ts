import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T608 @P2 @f:setari.voce @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Voce se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'voice')
})
