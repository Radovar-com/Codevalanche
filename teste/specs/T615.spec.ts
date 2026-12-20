import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T615 @P2 @f:setari.import @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Import se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'import')
})
