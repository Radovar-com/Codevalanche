import { test, expect } from '../fixtures/installed'
import { setup, completed, report, content } from './areas/d'
import { api, expectFile } from '../lib/user-journeys'

test('T114 @P2 — Undo restaurează conținutul anterior și păstrează conversația', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await setup(app, 'T114')
  const before = 'T114_ORIGINAL_șț\n'
  await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/files`, 'PUT', { path: 'T114-undo.txt', content: before, expectedPreviousContentSha256: 'absent' })
  const entries = await completed(app, w, 'Replace T114-undo.txt with exactly "T114_CHANGED\\n" (UTF-8). Do not change other files or use network.')
  await expectFile(app, w, 'T114-undo.txt', 'T114_CHANGED\n')
  await app.page.getByTestId('codevalanche-changed-files-undo').click()
  await expect(app.page.getByTestId('codevalanche-changed-files-undo-confirm')).toHaveCount(0)
  await expectFile(app, w, 'T114-undo.txt', before)
  await app.page.reload()
  await expectFile(app, w, 'T114-undo.txt', before)
  const after = content(await report(app, w))
  for (const original of content(entries)) expect(after).toContainEqual(original)
  expect(new URL(app.page.url()).searchParams.get('conversationId')).toBe(w.conversationId)
})
