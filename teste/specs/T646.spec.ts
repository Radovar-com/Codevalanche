import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T646 @P2 @f:setari.general @f:setari.document — Notificări: alegerea validă rămâne, „uneori” devine valoarea implicită', async ({ app }, info) => {
  await writeChange(app, patchBlock('notifications', { approvalRequests: 'unfocused', sound: true }))
  await expectCorrected(app, info, 'notifications', { approvalRequests: 'sometimes' }, { approvalRequests: 'always' })
  await expectCorrected(app, info, 'notifications', { agentFinished: 42 }, { agentFinished: 'unfocused' })
  await writeChange(app, patchBlock('notifications', { approvalRequests: 'unfocused', sound: true }))
  await expectPersisted(app, 'notifications', { approvalRequests: 'unfocused', sound: true })
})
