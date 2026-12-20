import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T620 @P2 @f:setari.despre @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Despre se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'about')
})
