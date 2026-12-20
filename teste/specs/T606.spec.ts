import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T606 @P2 @f:ai.conturi-oficiale @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › AI-urile tale se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'providers')
})
