import { expect, test } from '../fixtures/installed.ts'
import { startChaos, streamedAnswer } from '../fixtures/chaos-cli.ts'
import { ids, journey } from '../lib/user-journeys.ts'



test('T803 @P2 — JSON invalid produce un eșec controlat și permite o tură nouă', async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'CLI-ul trimite JSON invalid. UI arată un eșec lizibil și aceeași conversație răspunde la o nouă tură.', async () => {
    const probe = await startChaos(app, 'T803')
    const failed = await probe.settle(['failed'])
    expect(failed.events?.filter(event => event.kind === 'run.failed')).toHaveLength(1)
    const diagnostics = (failed.events ?? []).filter(event => event.kind === 'tool.failed').map(event => {
      const payload = event.payload as { error?: { code?: string; message?: string } }
      return [payload.error?.code, payload.error?.message].join(' ')
    })
    expect([failed.state?.failedReason, ...diagnostics].join(' ')).toMatch(/\binvalid_output\b/u)
    expect(streamedAnswer(failed)).toBe('')

    const assistant = app.page.getByTestId(ids.assistantMessage).last()
    const error = assistant.getByTestId('studio-chat-state-error')
    await expect(error).toBeVisible()
    await expect(error).toHaveText(/\S/u)
    await expect(assistant).not.toContainText(/invalid_output|\{invalid-json/u)
    await probe.reopen()
    const failedStatus = 'The run ended without producing an answer. Try again.'
    expect(await probe.answers()).toEqual([failedStatus])
    await probe.recover(info, failed, [failedStatus])
    return 'JSON-ul invalid a oprit tura fără răspuns fals sau cod brut în chat. O tură nouă a răspuns în aceeași conversație.'
  })
})
