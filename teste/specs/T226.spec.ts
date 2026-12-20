import { test } from '../fixtures/installed'
import { approvalAfterRestart } from './areas/i'

test('T226 @P2 — Claude Manual după restart respectă Allow și Deny pentru mutații reale', async ({ app }) => {
  test.setTimeout(480_000)
  await approvalAfterRestart(app, 'claude-code', 'T226')
})
