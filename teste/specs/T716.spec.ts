import { test, expect } from '../fixtures/installed'
import { call } from './areas/z-comun'
import { missionRoute } from './areas/e'
import { mission } from './areas/z-misiuni'
import { expectRefused, startLocalMission, waitTask } from './areas/z-misiuni-agenti'

test('T716 @P2 @f:misiuni.overview-library-usage @f:misiuni.agenti-defecte — Vederi și comenzi greșite: refuz curat, niciodată eroare 500', async ({ app }) => {
  test.setTimeout(300_000)
  const empty = await mission(app, 'T716-gol')
  for (const v of ['overview', 'library', 'usage']) {
    const r = await call(app, `${missionRoute(empty)}?${new URLSearchParams({ view: v, conversationId: empty.conversationId })}`)
    expectRefused(r, 'projects_mode_unavailable', `${v} înainte de prima tură a Coordonatorului`)
  }
  const m = await startLocalMission(app, 'T716', [{ title: 'T716 Agent', file: 't716.txt', content: 'T716\n' }])
  try {
    await waitTask(app, m.w, 'T716 Agent', ['done_not_verified'])
    const bad = [
      { what: 'vedere necunoscută', r: await call(app, `${missionRoute(m.w)}?${new URLSearchParams({ view: 'nu-exista', conversationId: m.w.conversationId })}`) },
      { what: 'restart fără requestId', r: await call(app, missionRoute(m.w), 'POST', { conversationId: m.w.conversationId, action: 'restart' }) },
      { what: 'task fără assignmentId', r: await call(app, missionRoute(m.w), 'POST', { conversationId: m.w.conversationId, action: 'task', taskAction: 'stop' }) },
      { what: 'acțiune necunoscută', r: await call(app, missionRoute(m.w), 'POST', { conversationId: m.w.conversationId, action: 'zboara' }) },
      { what: 'corp care nu e JSON', r: await call(app, missionRoute(m.w), 'POST', 'nu e json', { 'content-type': 'application/json' }, true) },
    ]
    for (const { what, r } of bad) {
      expect(r.status, `${what}: nu 500`).toBeLessThan(500)
      expectRefused(r, what.includes('JSON') ? /\w/u : /^projects_/u, what)
    }
  } finally { await m.fake.close() }
})
