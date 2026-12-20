import { test, expect } from '../fixtures/installed'
import { journey, writeTask, type Harness } from '../lib/user-journeys'

test('T022 jurnalul păstrează verdictul turelor reale încheiate cu succes', { tag: '@P2' }, async ({ app }, info) => {
  test.setTimeout(300_000)
  await journey(info, 'Codex și Claude creează fișierul și încheie tura fără respingerea jurnalului de evenimente.', async () => {
    for (const harness of ['codex', 'claude-code'] as Harness[]) {
      const saved = await writeTask(app, harness, 'T022', `journal-${harness}.txt`)
      expect(saved.result.state?.status).toBe('finished')
    }
    return 'Ambele CLI-uri reale au scris conținutul cerut; jurnalul a păstrat verdictul final reușit.'
  })
})
