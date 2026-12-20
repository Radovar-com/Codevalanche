import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T607 @P2 @f:local.biblioteca @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Modele locale se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'localAi')
})
