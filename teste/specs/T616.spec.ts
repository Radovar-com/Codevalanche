import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T616 @P2 @f:setari.computer-use @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Computer Use se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'computerUse')
})
