import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T655 @P3 @f:setari.companion @f:setari.document — Companion: personaj inventat și poziție în afara ecranului sunt corectate', async ({ app }, info) => {
  await expectCorrected(app, info, 'companion', { petId: 'dragon' }, { petId: 'crownling' })
  await expectCorrected(app, info, 'companion', { petId: 'custom', customSprite: 'data:image/svg+xml;base64,PHN2Zz4=' }, { petId: 'crownling', customSprite: null })
  await expectCorrected(app, info, 'companion', { position: { mode: 'free', xFraction: 5, yFraction: -3 } }, { position: { mode: 'free', xFraction: 1, yFraction: 0, edge: 'right' } })
  await writeChange(app, patchBlock('companion', { petId: 'ember', sounds: true }))
  await expectPersisted(app, 'companion', { petId: 'ember', sounds: true })
})
