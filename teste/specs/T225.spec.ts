import { test } from '../fixtures/installed'
import { approvalAfterRestart } from './areas/i'

test('T225 @P2 — Codex Ask după restart respectă Allow și Deny pentru mutații reale', async ({ app }) => {
  test.setTimeout(480_000)
  await approvalAfterRestart(app, 'codex', 'T225')
})
