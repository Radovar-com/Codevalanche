import { test, expect } from '../fixtures/installed'
import { enterGuest } from '../lib/user-journeys'
import { startLocalMission, taskAction, taskOf, waitTask } from './areas/z-misiuni-agenti'

test('T711 @P2 @f:misiuni.overview-library-usage — Citit / necitit și Acceptă pe un task rămân la fel după repornirea aplicației', async ({ app }) => {
  test.setTimeout(360_000)
  const plan = { title: 'T711 Agent citit', file: 't711.txt', content: 'T711\n' }
  const m = await startLocalMission(app, 'T711', [plan])
  try {
    await waitTask(app, m.w, plan.title, ['done_not_verified'])
    let task = await taskOf(app, m.w, plan.title)
    expect((await taskAction(app, m.w, task, 'mark_read')).status).toBe(200)
    expect((await taskOf(app, m.w, plan.title)).unread).toBe(false)
    task = await taskOf(app, m.w, plan.title)
    expect((await taskAction(app, m.w, task, 'mark_unread')).status).toBe(200)
    await app.restart(); await enterGuest(app)
    expect((await taskOf(app, m.w, plan.title)).unread, 'Necitit rămâne după restart.').toBe(true)
    task = await taskOf(app, m.w, plan.title)
    expect((await taskAction(app, m.w, task, 'accept')).status).toBe(200)
    await app.restart(); await enterGuest(app)
    const after = await taskOf(app, m.w, plan.title)
    expect(after.state, 'Acceptat rămâne după restart.').toBe('accepted_by_you')
    expect(after.unread).toBe(false)
  } finally { await m.fake.close() }
})
