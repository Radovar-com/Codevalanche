import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T612 @P2 @f:setari.git @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Git și terminal se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'sourceControl')
})
