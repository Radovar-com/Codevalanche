import { test, expect } from '../fixtures/installed'
import { command, expectCode, mission, projectState, settingsRevisionOf } from './areas/z-misiuni'

test('T698 @P2 @f:misiuni.setari — Timpii paznicului: sub 60 s sau peste o zi sunt refuzați; 60 s și 86.400 s merg', async ({ app }) => {
  const w = await mission(app, 'T698')
  const project = await projectState(app, w)
  test.skip(!project, 'Misiunea nu are încă proiect coordonator în acest profil.')
  let revision = settingsRevisionOf(project)
  for (const key of ['nudgeAfterSeconds', 'restartAfterSeconds', 'giveUpAfterSeconds']) {
    for (const bad of [59, 86_401, -60, 120.5]) await expectCode(await command(app, w, { action: 'settings', expectedSettingsRevision: revision, patch: { [key]: bad } }), 'projects_settings_invalid', `${key}=${bad}`)
    for (const good of [60, 86_400]) {
      expect((await command(app, w, { action: 'settings', expectedSettingsRevision: revision, patch: { [key]: good } })).data?.ok, `${key}=${good}`).toBe(true)
      revision = settingsRevisionOf(await projectState(app, w))
    }
  }
})
