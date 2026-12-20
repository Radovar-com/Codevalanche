import { test, expect } from '../fixtures/installed'
import { command, expectCode, mission, projectState, settingsRevisionOf } from './areas/z-misiuni'

test('T697 @P2 @f:misiuni.setari @f:pornire.restart-persistenta — Foldere pre-aprobate: dublurile (și cu litere mari) dispar, scopul de 8000 de caractere rămâne după restart', async ({ app }) => {
  const w = await mission(app, 'T697')
  const project = await projectState(app, w)
  test.skip(!project, 'Misiunea nu are încă proiect coordonator în acest profil.')
  const revision = settingsRevisionOf(project)
  const goal = 'Scop ăîșț '.repeat(800).slice(0, 8000)
  const r = await command(app, w, { action: 'settings', expectedSettingsRevision: revision, patch: { goal, preapprovedFolderPaths: ['C:\\Date\\A', 'c:\\date\\a', ' C:\\Date\\B '] } })
  expect(r.data?.ok).toBe(true)
  const check = async () => {
    const s = (await projectState(app, w))?.settings
    expect(s.goal).toBe(goal)
    expect(s.preapprovedFolderPaths).toEqual(['C:\\Date\\A', 'C:\\Date\\B'])
  }
  await check()
  await app.restart()
  await check()
  await expectCode(await command(app, w, { action: 'settings', expectedSettingsRevision: revision, patch: { goal: 'veche' } }), 'projects_settings_revision_stale', 'revizie veche')
})
