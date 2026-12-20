import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T604 @P2 @f:setari.scurtaturi @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Scurtături se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'shortcuts')
})
