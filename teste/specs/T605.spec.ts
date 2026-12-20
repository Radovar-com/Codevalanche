import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T605 @P2 @f:setari.companion @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Companion se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'companion')
})
