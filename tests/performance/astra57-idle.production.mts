import test from 'node:test'
import path from 'node:path'
import { measureIdle } from '../../scripts/measure-astra57-idle.mjs'

test('Linux production Studio stays within its hidden idle scheduling budget', { timeout: 2_400_000 }, async () => {
  await measureIdle({
    output: path.resolve('test-results/astra57-idle-production.json'),
    sampleMs: 30_000,
    settleMs: Number(process.env.ASTRA57_SETTLE_MS ?? 180_000),
    soakMs: Number(process.env.ASTRA57_SOAK_MS ?? 0),
    check: true,
  })
})
