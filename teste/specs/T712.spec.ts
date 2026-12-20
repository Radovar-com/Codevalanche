import { test, expect } from '../fixtures/installed'
import { readOrNull, startLocalMission, taskAction, taskOf, waitTask, expectRefused } from './areas/z-misiuni-agenti'

test('T712 @P2 @f:misiuni.agenti-defecte — Stop pe un agent blocat: taskul devine oprit, nu scrie nimic, revizia veche și taskul inexistent sunt refuzate curat', async ({ app }) => {
  test.setTimeout(360_000)
  const plan = { title: 'T712 Agent blocat', file: 't712.txt', content: 'NU TREBUIE\n', behavior: 'hang' as const }
  const m = await startLocalMission(app, 'T712', [plan])
  try {
    await waitTask(app, m.w, plan.title, ['working'], 90_000)
    const task = await taskOf(app, m.w, plan.title)
    expectRefused(await taskAction(app, m.w, task, 'stop', task.assignmentRevision + 5), 'projects_task_revision_stale', 'revizie veche')
    expectRefused(await taskAction(app, m.w, { ...task, assignmentId: 'agent-care-nu-exista' }, 'stop'), 'projects_task_not_found', 'task inexistent')
    expectRefused(await taskAction(app, m.w, task, 'explodeaza'), 'projects_task_action_invalid', 'acțiune necunoscută')
    expect((await taskAction(app, m.w, task, 'stop')).status).toBe(200)
    await waitTask(app, m.w, plan.title, ['stopped'], 30_000)
    expect((await taskOf(app, m.w, plan.title)).nativeWorking).toBe(false)
    expect(await readOrNull(m.written.get(plan.title))).toBeNull()
  } finally { await m.fake.close() }
})
