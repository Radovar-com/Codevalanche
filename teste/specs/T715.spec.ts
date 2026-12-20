import { test, expect } from '../fixtures/installed'
import { enterGuest } from '../lib/user-journeys'
import { readOrNull, startLocalMission, tasks, view, waitTask } from './areas/z-misiuni-agenti'

test('T715 @P2 @f:misiuni.agenti-reali — Repornirea aplicației în timp ce un agent lucrează: după repornire există tot un singur task și un singur rezultat, fără dubluri', async ({ app }, info) => {
  test.setTimeout(480_000)
  const plan = { title: 'T715 Agent restart', file: 't715.txt', content: 'Restart T715 o singură dată\n', behavior: 'slow' as const, delayMs: 20_000 }
  const m = await startLocalMission(app, 'T715', [plan])
  try {
    await waitTask(app, m.w, plan.title, ['working'], 90_000)
    await app.restart(); await enterGuest(app)
    const t = await waitTask(app, m.w, plan.title, ['done_not_verified', 'stopped', 'waiting_on_you'], 240_000)
    await info.attach('stare-dupa-restart', { body: Buffer.from(JSON.stringify(t, null, 2)), contentType: 'application/json' })
    const all = await tasks(app, m.w)
    expect(all.filter(x => x.title === plan.title), 'Restartul nu dublează agentul.').toHaveLength(1)
    expect((await view(app, m.w, 'library')).items.length).toBeLessThanOrEqual(1)
    if (t.state === 'done_not_verified') expect(await readOrNull(m.written.get(plan.title)), 'Fișierul are conținutul o singură dată.').toBe(plan.content)
    else expect(t.summary ?? '', 'Dacă agentul s-a oprit, rezumatul e o propoziție, nu un cod.').not.toMatch(/^[a-z]+(_[a-z0-9]+)+$/u)
  } finally { await m.fake.close() }
})
