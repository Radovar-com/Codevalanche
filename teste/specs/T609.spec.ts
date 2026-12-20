import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T609 @P2 @f:setari.pluginuri @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Pluginuri se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'plugins')
})
