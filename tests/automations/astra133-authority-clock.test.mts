import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import { resolveCodevalancheCargoOutputDirectory } from '../../scripts/codevalanche-desktop-cargo-target.mjs'
import { readCodevalancheDesktopAutomationDeliveryResponse } from '../../lib/desktop/codevalancheDesktopAutomationDeliveryContract.ts'
import { createCodevalancheDesktopAutomationDeliveryClient } from '../../lib/desktop/codevalancheDesktopAutomationDeliveryClient.ts'
const authorityId = `adv1:${'a'.repeat(64)}:atm_a`
test('Astra133 complete retry clock response accepts every root and rejects malformed deadlines', () => {
  const result = { kind: 'clock_deadlines', authorityId, authorityPresent: true, activeLease: false, deferredAtMs: null, cooldownUntilMs: null,
    retryDeadlines: [{ rootOccurrenceId: 'a', dueAtMs: 11000 }, { rootOccurrenceId: 'b', dueAtMs: 11500 }] }
  const frame = (r: unknown) => ({ protocolVersion: 1, requestId: 'clock', type: 'result', result: r })
  assert.deepEqual(readCodevalancheDesktopAutomationDeliveryResponse(frame(result))?.result, result)
  assert.equal(readCodevalancheDesktopAutomationDeliveryResponse(frame({ ...result, retryDeadlines: [{ rootOccurrenceId: 'a', dueAtMs: 'bad' }] })), null)
})
test('Astra133 production native query returns two independent retries without modifying custody', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'astra133-retries-')); t.after(() => rm(root, { recursive: true, force: true }))
  const executablePath = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot: path.resolve('desktop/native/rust') }),
    `codevalanche-automation-delivery-host${process.platform === 'win32' ? '.exe' : ''}`)
  const client = createCodevalancheDesktopAutomationDeliveryClient({ host: { kind: 'explicit', executablePath }, env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root } })
  const projection = { authorityId, automationId: 'atm_a', workspaceRootDigest: 'a'.repeat(64), revision: 1, fingerprint: 'f'.repeat(64), createdAtMs: 0,
    enabled: true, timeZone: 'UTC', schedule: null, misfirePolicy: 'run_once' as const, cooldownUntilMs: null, definitionFingerprint: 'd'.repeat(64),
    retryPolicy: { strategy: 'fixed' as const, maxAttempts: 3, baseDelayMs: 3600000, maxDelayMs: 3600000, retryCanceled: false } }
  await client.upsertAuthority({ projection, legacyRunningRunIds: [] }); await client.activateAuthority({ authorityId, fingerprint: projection.fingerprint, reconciledLegacyRunIds: [] })
  const due: number[] = []
  for (let i = 0; i < 2; i++) {
    const claimed = await client.claimManual({ authorityId, fingerprint: projection.fingerprint, leaseOwnerId: 'owner', manualOfRunId: null })
    const completed = await client.complete({ authorityId, claimId: claimed.lease.claimId, leaseOwnerId: 'owner', outcome: 'failed' })
    due.push(completed.retryScheduledForMs!)
  }
  assert.ok(client.clockDeadlines, 'complete native clock query is required')
  const first = await client.clockDeadlines!({ authorityId }); const second = await client.clockDeadlines!({ authorityId })
  assert.deepEqual(first, second); assert.deepEqual(first.retryDeadlines.map(row => row.dueAtMs), due)
  assert.equal(first.retryDeadlines.length, 2)
})
