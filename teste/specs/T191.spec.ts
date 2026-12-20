import { test } from '../fixtures/installed'
import { crashAndRecover, pendingApproval, recoverApproval, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T191 @P2 — Crash la aprobare nu acordă permisiune implicită și conversația poate continua', async ({ app }) => {
  test.setTimeout(360_000)
  const saved = await pendingApproval(app, 'T191')
  await crashAndRecover(app)
  await recoverApproval(app, saved)
})
