import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T621 @P2 @f:setari.ghid @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Ghid de pornire se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'setupGuide')
})
