import { test } from '../fixtures/installed'
import { closeAndReopen, pendingApproval, recoverApproval, robustnessPrerequisites } from './areas/h'

robustnessPrerequisites()

test('T192 @P2 — Close la aprobare încheie procesul fără a executa comanda neaprobată', async ({ app }) => {
  test.setTimeout(360_000)
  const saved = await pendingApproval(app, 'T192')
  await closeAndReopen(app)
  await recoverApproval(app, saved)
})
