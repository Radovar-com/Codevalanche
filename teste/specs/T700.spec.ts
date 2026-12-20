import { test, expect } from '../fixtures/installed'
import { command, expectCode, mission, projectState } from './areas/z-misiuni'

test('T700 @P2 @f:misiuni.autonomie @f:pornire.restart-persistenta — „Păstrează pe acest PC”: revizie veche refuzată, cea corectă rămâne după restart', async ({ app }) => {
  const w = await mission(app, 'T700')
  const project = await projectState(app, w)
  test.skip(!project, 'Misiunea nu are încă proiect coordonator în acest profil.')
  const revision = project!.dataPolicyRevision ?? 0
  await expectCode(await command(app, w, { action: 'data_policy', expectedPolicyRevision: revision + 5, boundary: 'device_only' }), 'projects_data_policy_revision_stale', 'revizie inventată')
  expect((await command(app, w, { action: 'data_policy', expectedPolicyRevision: revision, boundary: 'device_only' })).data?.ok).toBe(true)
  await app.restart()
  const after = await projectState(app, w) as any
  expect(after.dataPolicy?.boundary ?? after.dataPolicy).toMatch(/device_only/u)
  expect(after.dataPolicyRevision).toBe(revision + 1)
})
