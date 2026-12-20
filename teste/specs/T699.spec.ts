import { test, expect } from '../fixtures/installed'
import { command, expectCode, mission, projectState } from './areas/z-misiuni'

test('T699 @P2 @f:misiuni.autonomie — Autonomie „turbo” și politică de date „cloud” sunt refuzate; nimic nu se schimbă', async ({ app }) => {
  const w = await mission(app, 'T699')
  const project = await projectState(app, w)
  test.skip(!project, 'Misiunea nu are încă proiect coordonator în acest profil.')
  const before = JSON.stringify([project!.autonomy, project!.autonomyRevision, (project as any).dataPolicy, project!.dataPolicyRevision])
  await expectCode(await command(app, w, { action: 'autonomy', expectedAutonomyRevision: project!.autonomyRevision ?? 0, mode: 'turbo' }), /projects_command_invalid|projects_settings_action_unavailable|invalid/u, 'autonomie turbo')
  await expectCode(await command(app, w, { action: 'data_policy', expectedPolicyRevision: project!.dataPolicyRevision ?? 0, boundary: 'cloud' }), /projects_command_invalid|invalid/u, 'politică cloud')
  const after = await projectState(app, w)
  expect(JSON.stringify([after!.autonomy, after!.autonomyRevision, (after as any).dataPolicy, after!.dataPolicyRevision])).toBe(before)
})
