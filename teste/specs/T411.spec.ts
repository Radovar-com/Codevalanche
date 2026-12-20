import { test } from '../fixtures/installed.ts'
import { runMissionQueueCase } from '../fixtures/missions-queue-T411.ts'
import { journey } from '../lib/user-journeys.ts'

test('T411 @P2 — Opt workeri pornesc toți odată, fără limită', async ({ app }, info) => {
  test.setTimeout(300_000)
  await journey(info, 'Fără limită de agenți, toți cei opt pornesc odată, niciunul nu stă la coadă și fiecare încheie câte o singură tură.', async () => {
    await runMissionQueueCase(app, info, 'T411')
    return 'Fără limită de agenți, toți cei opt pornesc odată, niciunul nu stă la coadă și fiecare încheie câte o singură tură.'
  })
})
