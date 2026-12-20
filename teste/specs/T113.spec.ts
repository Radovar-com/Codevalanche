import { test, expect } from '../fixtures/installed'
import { setup, completed } from './areas/d'
import { api, expectFile } from '../lib/user-journeys'

test('T113 @P2 — Anularea confirmării Undo păstrează modificarea reală', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await setup(app, 'T113')
  const before = 'T113_BEFORE\n', after = 'T113_AFTER\n'
  const paths = ['T113-one.txt', 'T113-two.txt', 'T113-three.txt', 'T113-four.txt']
  for (const path of paths) await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/files`, 'PUT', { path, content: before, expectedPreviousContentSha256: 'absent' })
  await completed(app, w, `Replace each of ${paths.join(', ')} with exactly "T113_AFTER\\n" (UTF-8). Modify all four in this turn. Do not change other files or use network.`)
  for (const path of paths) await expectFile(app, w, path, after)
  await app.page.getByTestId('codevalanche-changed-files-undo').click()
  const confirm = app.page.getByTestId('codevalanche-changed-files-undo-confirm')
  await expect(confirm).toBeVisible()
  for (const path of paths) await expectFile(app, w, path, after)
  await confirm.press('Escape')
  await expect(confirm).toHaveCount(0)
  for (const path of paths) await expectFile(app, w, path, after)
  await app.page.reload()
  for (const path of paths) await expectFile(app, w, path, after)
})
