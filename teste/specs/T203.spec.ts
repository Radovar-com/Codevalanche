import { test, expect } from '../fixtures/installed'
import { send, finish, expectFile } from '../lib/user-journeys'
import { prepare, route, raw } from './areas/i'

test('T203 @P2 — Claude Undo elimină fișierul creat și Redo restaurează exact octeții', async ({ app }) => {
  test.setTimeout(300_000)
  const w = await prepare(app, 'claude-code', 'T203')
  const runId = await send(app, w, 'Create t203-hello.txt using your file editing tool with exactly hi (two UTF-8 bytes). Do not use network or change other files. Reply DONE_T203.')
  await finish(app, runId, 'claude-code')
  await expectFile(app, w, 't203-hello.txt', 'hi')
  const journal = app.page.getByTestId('agent-turn-journal')
  await expect(journal).toHaveCount(1)
  await journal.getByRole('button', { name: /^(Undo this turn’s changes|Anulează modificările acestei ture)$/u }).click()
  await expect.poll(async () => (await raw(app, `${route(w)}/files?path=t203-hello.txt`)).status).toBe(404)
  await journal.getByRole('button', { name: /^(Redo|Refă)$/u }).click()
  await expectFile(app, w, 't203-hello.txt', 'hi')
  await app.restart()
  await expectFile(app, w, 't203-hello.txt', 'hi')
  expect((await raw(app, `${route(w)}/agent-turns?runId=${encodeURIComponent(runId)}`)).body.turn.status).toBe('complete')
})
