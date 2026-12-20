import { test, expect } from '../fixtures/installed'
import { project, openConversation, api, ownedPath, ids } from '../lib/user-journeys'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { route } from './areas/i'

test('T216 @P2 — Files redeschis nu declară gol folderul cu marker real pe disc', async ({ app }) => {
  const w = await project(app)
  const file = await ownedPath(app, path.join(w.rootDir, w.markerPath))
  expect(await readFile(file, 'utf8')).toBe('PLAYLIST_ALFA\n')
  await app.restart(); await openConversation(app, w)
  const toggle = app.page.getByTestId('codevalanche-pane-bar-files')
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  const files = app.page.getByTestId('codevalanche-pane-files-body')
  await files.getByTestId(ids.file(w.markerPath)).click()
  await expect(files.getByTestId(ids.filePath)).toHaveText(w.markerPath)
  await expect(files.locator('.cm-content')).toHaveText('PLAYLIST_ALFA')
  expect((await api(app, `${route(w)}/files?path=${w.markerPath}`)).content).toBe(await readFile(file, 'utf8'))
})
