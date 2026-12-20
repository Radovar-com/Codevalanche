import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T651 @P2 @f:setari.arhiva @f:setari.document — Arhivare: zilele sunt ținute între 1 și 3650; text în loc de număr devine 7', async ({ app }, info) => {
  await expectCorrected(app, info, 'archive', { archiveAfterDays: 0 }, { archiveAfterDays: 1 })
  await expectCorrected(app, info, 'archive', { archiveAfterDays: 99999 }, { archiveAfterDays: 3650 })
  await expectCorrected(app, info, 'archive', { archiveAfterDays: 12.9 }, { archiveAfterDays: 12 })
  await expectCorrected(app, info, 'archive', { archiveAfterDays: 'abc' }, { archiveAfterDays: 7 })
  await expectCorrected(app, info, 'archive', { autoArchiveInactiveConversations: 'yes' }, { autoArchiveInactiveConversations: false })
  await writeChange(app, patchBlock('archive', { autoArchiveInactiveConversations: true, archiveAfterDays: 30 }))
  await expectPersisted(app, 'archive', { autoArchiveInactiveConversations: true, archiveAfterDays: 30 })
})
