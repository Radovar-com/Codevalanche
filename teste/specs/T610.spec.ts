import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T610 @P2 @f:setari.proiecte @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Proiecte se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'projects')
})
