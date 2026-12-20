import { test } from '../fixtures/installed'
import { languageJourney, languagePrerequisites } from './areas/g'

languagePrerequisites()
test('T171 @P2 — Limba portugheză braziliană: etichete reale, layout și persistență după restart', async ({ app }, info) => {
  test.setTimeout(240_000)
  await languageJourney(app, info, 'pt-BR')
})
