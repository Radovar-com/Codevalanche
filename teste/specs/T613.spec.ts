import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T613 @P2 @f:setari.activitate @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Activitate se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'activityInbox')
})
