import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T647 @P2 @f:setari.general @f:setari.document — Composer: așteptarea e ținută între 1 și 1440 de minute, rotunjită', async ({ app }, info) => {
  await expectCorrected(app, info, 'composer', { autoContinueWaitMinutes: 0 }, { autoContinueWaitMinutes: 1 })
  await expectCorrected(app, info, 'composer', { autoContinueWaitMinutes: 5000 }, { autoContinueWaitMinutes: 1440 })
  await expectCorrected(app, info, 'composer', { autoContinueWaitMinutes: 7.6 }, { autoContinueWaitMinutes: 8 })
  await expectCorrected(app, info, 'composer', { followUpBehavior: 'later' }, { followUpBehavior: 'steer' })
  await writeChange(app, patchBlock('composer', { followUpBehavior: 'queue', autoContinueWaitMinutes: 12 }))
  await expectPersisted(app, 'composer', { followUpBehavior: 'queue', autoContinueWaitMinutes: 12 })
})
