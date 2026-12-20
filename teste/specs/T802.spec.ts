import { expect, test } from '../fixtures/installed.ts'
import { partialReply, startChaos, streamedAnswer } from '../fixtures/chaos-cli.ts'
import { ids, journey } from '../lib/user-journeys.ts'



test('T802 @P2 — Căderea CLI după deltă păstrează răspunsul parțial', async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'Delta ajunge înainte de cădere, rămâne după redeschidere și conversația răspunde din nou.', async () => {
    const probe = await startChaos(app, 'T802')
    const failed = await probe.settle(['failed', 'interrupted'])
    const terminal = failed.events?.filter(event => event.kind === 'run.failed' || event.kind === 'run.cancelled')
    expect(terminal).toHaveLength(1)
    expect(streamedAnswer(failed, terminal![0]!.seq)).toBe(partialReply)
    await probe.crashExit()

    await probe.reopen()
    await expect.poll(probe.answers).toEqual([partialReply])
    const partial = app.page.getByTestId(ids.assistantMessage).getByTestId(ids.assistantBody).filter({ hasText: partialReply })
    await expect(partial).toHaveCount(1)
    await expect(partial.getByText(partialReply, { exact: true })).toBeVisible()
    await probe.recover(info, failed, [partialReply])
    return 'Jurnalul nativ confirmă delta înainte de terminal, iar jurnalul CLI confirmă căderea. Parțialul apare exact o dată după redeschidere și următoarea tură răspunde.'
  })
})
