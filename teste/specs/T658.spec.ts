import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T658 @P3 @f:setari.git @f:setari.document — Diff: „true” ca text nu pornește ignorarea spațiilor; true real rămâne', async ({ app }, info) => {
  await expectCorrected(app, info, 'diff', { ignoreWhitespaceByDefault: 'true' }, { ignoreWhitespaceByDefault: false })
  await writeChange(app, patchBlock('diff', { ignoreWhitespaceByDefault: true }))
  await expectPersisted(app, 'diff', { ignoreWhitespaceByDefault: true })
})
