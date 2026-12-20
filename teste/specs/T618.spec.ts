import { test } from '../fixtures/installed'
import { sectionJourney } from './areas/z-setari'

test('T618 @P2 @f:setari.energie @f:ui.tema-intunecata @f:ui.fara-coduri-brute — Setări › Energie se deschide curat în ambele teme și după restart', async ({ app }, info) => {
  await sectionJourney(app, info, 'power')
})
