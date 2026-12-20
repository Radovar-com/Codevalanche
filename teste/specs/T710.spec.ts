import { test, expect } from '../fixtures/installed'
import { openConversation } from '../lib/user-journeys'
import { evidence, expectNoRawText } from './areas/z-comun'
import { startLocalMission, taskOf, view, waitTask } from './areas/z-misiuni-agenti'

test('T710 @P2 @f:misiuni.overview-library-usage — Overview, Library și Usage după un agent terminat: rezumat, un rezultat, Coordonatorul primul la consum', async ({ app }, info) => {
  test.setTimeout(360_000)
  const plan = { title: 'T710 Agent rezumat', file: 't710.txt', content: 'T710\n' }
  const m = await startLocalMission(app, 'T710', [plan])
  try {
    await waitTask(app, m.w, plan.title, ['done_not_verified'])
    const task = await taskOf(app, m.w, plan.title)
    expect(task.summary ?? '', 'Rezumatul taskului este ultimul răspuns al agentului.').toContain('Gata: T710 Agent rezumat')
    expect(task.nativeWorking).toBe(false)
    const overview = await view(app, m.w, 'overview')
    expect(overview.lifecycle).toBe('active')
    expect(overview.coordinatorConversationId).toBe(m.w.conversationId)
    const library = await view(app, m.w, 'library')
    expect(library.items).toHaveLength(1)
    expect(library.items[0].conversationId).toBe(task.conversationId)
    const usage = await view(app, m.w, 'usage')
    await evidence(info, 'usage', usage)
    const threads = usage.threads as any[]
    expect(threads.length).toBeGreaterThanOrEqual(2)
    expect(threads[0].conversationId, 'Coordonatorul apare primul la consum.').toBe(m.w.conversationId)
    const shares = threads.map(t => Number(t.share ?? 0))
    expect(shares.every(s => s >= 0 && s <= 1)).toBe(true)
    expect(Math.abs(shares.reduce((a, b) => a + b, 0) - 1), 'Procentele adunate dau 100%.').toBeLessThan(0.01)
    const total = threads.reduce((a, t) => a + Number(t.totalTokens ?? 0), 0)
    expect(total).toBeGreaterThan(0)
    await openConversation(app, m.w)
    await expectNoRawText(app.page.locator('main'), 'pagina misiunii cu un agent terminat')
  } finally { await m.fake.close() }
})
