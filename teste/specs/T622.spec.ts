import { test, expect } from '../fixtures/installed'
import { call } from './areas/z-comun'
import { noMatch, openSettings, searchSettings, tab } from './areas/z-setari'

test('T622 @P2 @f:setari.telefon-oprit @f:setari.cautare — Legătura cu telefonul nu apare în Setări cât timp e oprită', async ({ app }) => {
  const flags = await call(app, '/api/codevalanche-desktop/feature-flags')
  const phone = flags.data?.flags?.phoneCompanion ?? flags.data?.phoneCompanion ?? flags.data?.snapshot?.phoneCompanion
  test.skip(phone?.enabled === true, 'Profilul de test are telefonul pornit local; regula verifică versiunea publică, unde e oprit.')
  await openSettings(app)
  await expect(tab(app, 'connections')).toHaveCount(0)
  for (const query of ['phone pairing', 'telefon', 'trusted devices']) {
    await searchSettings(app, query)
    await expect(app.page.getByRole('button', { name: /(Connections|Conexiuni|Device connections|Conexiuni cu dispozitive)/u })).toHaveCount(0)
  }
  await searchSettings(app, 'zzqqxx')
  await expect(noMatch(app)).toBeVisible()
})
