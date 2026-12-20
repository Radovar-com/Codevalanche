import { test } from '../fixtures/installed'
import { freshConversation, openConversation, selectHarness, selectPermission, send, finish, journey } from '../lib/user-journeys'

test('T039 al doilea mesaj Codex ajunge la furnizor în aceeași conversație', { tag: '@P2' }, async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'Două mesaje Codex în aceeași conversație se încheie fără întrerupere la reluarea procesului.', async () => {
    const workspace = await freshConversation(app, 'codex', 'T039')
    await openConversation(app, workspace)
    await selectHarness(app, 'codex')
    await selectPermission(app, 'codex', 'full')
    await finish(app, await send(app, workspace, 'Reply exactly PLAYLIST_T039_FIRST. Do not use tools or change files.'), 'codex')
    await finish(app, await send(app, workspace, 'Reply exactly PLAYLIST_T039_SECOND. Do not use tools or change files.'), 'codex')
    return 'Ambele mesaje au primit răspuns de la Codex în aceeași conversație și cu același mod Acces complet.'
  })
})
