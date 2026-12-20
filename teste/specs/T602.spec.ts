import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T602 @P2 @f:setari.profil @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Profil se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'profile')
})
