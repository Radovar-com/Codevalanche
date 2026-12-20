import { expect, test } from '../fixtures/installed.ts'
import { startChaos, streamedAnswer } from '../fixtures/chaos-cli.ts'
import { ids, journey, readRun } from '../lib/user-journeys.ts'



test('T801 @P2 — Stop încheie tura CLI tăcută și păstrează conversația', async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'Stop încheie tura tăcută și aceeași conversație răspunde la o tură nouă.', async () => {
    const probe = await startChaos(app, 'T801')
    await expect.poll(async () => (await readRun(app, probe.runId)).state?.status).toBe('running')
    const stop = app.page.getByTestId(ids.stop)
    await expect(stop).toBeEnabled()
    await stop.click()

    const cancelled = await probe.settle(['cancelled'])
    expect(cancelled.events?.filter(event => event.kind === 'run.cancelled')).toHaveLength(1)
    expect(streamedAnswer(cancelled)).toBe('')
    await probe.reopen()
    const stoppedStatus = 'The run was stopped before it produced an answer.'
    expect(await probe.answers()).toEqual([stoppedStatus])
    await probe.recover(info, cancelled, [stoppedStatus])
    return 'Tura tăcută a fost anulată din UI. Aceeași conversație și același fișier martor au rămas intacte, iar o singură tură nouă a răspuns.'
  })
})
