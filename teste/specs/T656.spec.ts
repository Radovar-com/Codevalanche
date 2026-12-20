import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T656 @P2 @f:setari.voce @f:setari.document — Voce: viteza ținută între 0,5 și 2, limbă necunoscută devine automată', async ({ app }, info) => {
  await expectCorrected(app, info, 'voice', { speakingRate: 3 }, { speakingRate: 2 })
  await expectCorrected(app, info, 'voice', { speakingRate: 0.1 }, { speakingRate: 0.5 })
  await expectCorrected(app, info, 'voice', { speakingRate: 1.33 }, { speakingRate: 1.35 })
  await expectCorrected(app, info, 'voice', { dictationLanguage: 'xx' }, { dictationLanguage: 'auto' })
  await expectCorrected(app, info, 'voice', { route: 'provider' }, { route: 'openai' })
  await expectCorrected(app, info, 'voice', { turnEndSilenceMs: 99999 }, { turnEndSilenceMs: 3000 })
  await writeChange(app, patchBlock('voice', { dictationLanguage: 'ro', speakingRate: 1.25 }))
  await expectPersisted(app, 'voice', { dictationLanguage: 'ro', speakingRate: 1.25 })
})
