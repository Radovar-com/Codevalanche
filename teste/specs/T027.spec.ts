import { test } from '../fixtures/installed'
import { freshConversation, openConversation, selectHarness, selectPermission, send, finish, journey, type Harness } from '../lib/user-journeys'

test('T027 schimbarea Codex → Claude păstrează conversația funcțională', { tag: '@P2' }, async ({ app }, info) => {
  test.setTimeout(300_000)
  await journey(info, 'După Codex, Claude răspunde în aceeași conversație fără eroare de oprire a proceselor.', async () => {
    const workspace = await freshConversation(app, 'codex', 'T027')
    await openConversation(app, workspace)
    for (const harness of ['codex', 'claude-code', 'codex'] as Harness[]) {
      await selectHarness(app, harness)
      await selectPermission(app, harness, 'full')
      await finish(app, await send(app, workspace, `Reply exactly PLAYLIST_T027_${harness}. Do not change any files.`), harness)
    }
    return 'CLI-urile reale au răspuns în aceeași conversație, în ordinea Codex, Claude și din nou Codex.'
  })
})
