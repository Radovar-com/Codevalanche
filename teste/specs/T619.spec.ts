import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T619 @P2 @f:setari.feedback @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Feedback se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'feedback')
})
