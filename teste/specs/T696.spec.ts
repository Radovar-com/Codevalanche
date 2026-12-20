import { test, expect } from '../fixtures/installed'
import { command, expectCode, mission, projectState, settingsRevisionOf } from './areas/z-misiuni'

test('T696 @P2 @f:misiuni.setari — Setări de misiune: patch gol, cheie necunoscută și foldere relative sunt refuzate', async ({ app }) => {
  const w = await mission(app, 'T696')
  const project = await projectState(app, w)
  test.skip(!project, 'Misiunea nu are încă proiect coordonator în acest profil.')
  const revision = settingsRevisionOf(project)
  for (const patch of [{}, { color: 'red' }, { preapprovedFolderPaths: ['relativ\\folder'] }, { preapprovedFolderPaths: [''] }, { preapprovedFolderPaths: Array.from({ length: 33 }, (_, i) => `C:\\f${i}`) }, { localAccess: 'da' }, { goal: 'x'.repeat(8001) }]) {
    await expectCode(await command(app, w, { action: 'settings', expectedSettingsRevision: revision, patch }), 'projects_settings_invalid', JSON.stringify(patch).slice(0, 60))
  }
  expect(settingsRevisionOf(await projectState(app, w))).toBe(revision)
})
