import { test, expect } from '../fixtures/installed'
import { call } from './areas/z-comun'
import { missionRoute } from './areas/e'
import { expectRefused, readOrNull, startLocalMission, taskOf, view, waitTask } from './areas/z-misiuni-agenti'
import { projectState, settingsRevisionOf } from './areas/z-misiuni'

test('T714 @P2 @f:misiuni.agenti-defecte — Arhivarea în timp ce un agent lucrează: agentul se oprește, nu scrie nimic, setările nu mai pot fi schimbate', async ({ app }) => {
  test.setTimeout(360_000)
  const plan = { title: 'T714 Agent lent', file: 't714.txt', content: 'NU\n', behavior: 'slow' as const, delayMs: 30_000 }
  const m = await startLocalMission(app, 'T714', [plan])
  try {
    await waitTask(app, m.w, plan.title, ['working'], 90_000)
    const revision = settingsRevisionOf(await projectState(app, m.w))
    const archived = await call(app, missionRoute(m.w), 'POST', { conversationId: m.w.conversationId, action: 'archive' })
    expect(archived.status).toBe(200)
    await waitTask(app, m.w, plan.title, ['stopped'], 30_000)
    expect((await taskOf(app, m.w, plan.title)).nativeWorking).toBe(false)
    expect((await view(app, m.w, 'overview')).lifecycle).toBe('archived')
    const refused = await call(app, missionRoute(m.w), 'POST', { conversationId: m.w.conversationId, action: 'settings', expectedSettingsRevision: revision, patch: { useWorktrees: false } })
    expectRefused(refused, 'projects_mode_unavailable', 'setări după arhivare')
    await new Promise(r => setTimeout(r, 35_000)) // modelul lent ar fi răspuns acum; nimic nu trebuie scris
    expect(await readOrNull(m.written.get(plan.title))).toBeNull()
    expect(m.written.size === 0 || (await readOrNull([...m.written.values()][0])) === null).toBe(true)
  } finally { await m.fake.close() }
})
