import { test, expect } from '../fixtures/installed'
import { finish, send } from '../lib/user-journeys'
import { expectNoRawText } from './areas/z-comun'
import { readOrNull, startLocalMission, taskOf, waitTask } from './areas/z-misiuni-agenti'

test('T713 @P2 @f:misiuni.agenti-defecte — Un agent al cărui model cade (răspuns tăiat, eroare 500) nu rămâne „lucrează” la nesfârșit; celălalt agent termină normal', async ({ app }) => {
  test.setTimeout(480_000)
  const plans = [
    { title: 'T713 Agent tăiat', file: 't713-a.txt', content: 'NU\n', behavior: 'cut' as const },
    { title: 'T713 Agent eroare', file: 't713-b.txt', content: 'NU\n', behavior: 'error' as const },
    { title: 'T713 Agent bun', file: 't713-c.txt', content: 'Bun T713\n' },
  ]
  const m = await startLocalMission(app, 'T713', plans)
  try {
    await waitTask(app, m.w, 'T713 Agent bun', ['done_not_verified'])
    expect(await readOrNull(m.written.get('T713 Agent bun'))).toBe('Bun T713\n')
    for (const title of ['T713 Agent tăiat', 'T713 Agent eroare']) {
      const t = await waitTask(app, m.w, title, ['stopped', 'waiting_on_you', 'done_not_verified'], 240_000)
      expect((await taskOf(app, m.w, title)).nativeWorking, `${title} nu mai lucrează.`).toBe(false)
      expect(t.summary ?? '', 'Fără coduri brute în rezumat.').not.toMatch(/\bundefined\b|\[object Object\]|\bNaN\b/u)
    }
    await expectNoRawText(app.page.locator('main'), 'misiunea după agenți căzuți')
    const next = await send(app, m.w, 'Ce mai fac agenții?')
    await finish(app, next, 'claude-code')
  } finally { await m.fake.close() }
})
