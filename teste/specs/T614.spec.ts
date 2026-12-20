import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T614 @P2 @f:setari.arhiva @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Arhivă se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'archive')
})
