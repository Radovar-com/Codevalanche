import { test, expect } from '../fixtures/installed'
import { ids, readRun } from '../lib/user-journeys'
import { interrupted, exactReply, report } from './areas/i'

test('T222 @P2 — Stop Claude în streaming păstrează parțialul și permite următoarea tură', async ({ app }, info) => {
  test.setTimeout(360_000)
  const { w, runId, marker } = await interrupted(app, 'claude-code', 'T222')
  try {
    await app.page.getByTestId(ids.stop).click()
    await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 30_000 }).toBe('cancelled')
    await expect(app.page.getByTestId(ids.stop)).not.toBeVisible()
    await exactReply(app, w, 'claude-code', 'AFTER_STOP_T222')
    expect((await report(app, w)).some(row => row.kind === 'agent' && row.body.includes(marker))).toBe(true)
  } finally {
    const result = await readRun(app, runId).catch(() => null)
    const code = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/u.test(value) ? value : undefined
    await info.attach('Starea nativă după Stop, fără conținutul conversației', {
      body: Buffer.from(JSON.stringify({ status: result?.state?.status, failedReason: code(result?.state?.failedReason),
        cancelRequested: result?.state?.cancelRequested,
        events: result?.events?.filter(event => /^(run\.|tool\.(?:requested|started|completed|failed)$)/u.test(event.kind)).slice(-24).map(event => {
          const payload = event.payload as { reason?: unknown; error?: { code?: unknown } } | null
          return { kind: event.kind, reason: code(payload?.reason), errorCode: code(payload?.error?.code) }
        }) })), contentType: 'application/json',
    })
  }
})
