import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T650 @P2 @f:setari.git @f:setari.document — Prefixul de branch interzis de git nu se salvează; unul bun rămâne după restart', async ({ app }, info) => {
  for (const bad of ['-x/', '/x', 'a..b', 'x.lock', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a/.b', '@{x', 'y'.repeat(65)]) {
    await expectCorrected(app, info, 'git', { branchPrefix: bad }, { branchPrefix: '' })
  }
  await expectCorrected(app, info, 'git', { pullRequestMergeMethod: 'octopus' }, { pullRequestMergeMethod: 'merge' })
  await writeChange(app, patchBlock('git', { branchPrefix: 'echipa/fix-', pullRequestMergeMethod: 'squash' }))
  await expectPersisted(app, 'git', { branchPrefix: 'echipa/fix-', pullRequestMergeMethod: 'squash' })
})
