import { test, expect } from '../fixtures/installed'
import { evidence } from './areas/z-comun'
import { readOrNull, startLocalMission, tasks, view, waitTask, type AgentPlan } from './areas/z-misiuni-agenti'

test('T709 @P2 @f:local.in-misiuni @f:misiuni.agenti-reali — Misiune cu model local: Coordonatorul pornește 2 agenți, fiecare scrie exact fișierul lui', async ({ app }, info) => {
  test.setTimeout(420_000)
  const plans: AgentPlan[] = [
    { title: 'T709 Agent unu', file: 't709-unu.txt', content: 'Unu T709 ăîșț\n' },
    { title: 'T709 Agent doi', file: 't709-doi.txt', content: 'Doi T709 ĂÎȘȚ\n' },
  ]
  const m = await startLocalMission(app, 'T709', plans)
  try {
    for (const p of plans) await waitTask(app, m.w, p.title, ['done_not_verified'])
    for (const p of plans) expect(await readOrNull(m.written.get(p.title)), `Fișierul lui „${p.title}”.`).toBe(p.content)
    const all = await tasks(app, m.w)
    expect(all.map(t => t.title).sort()).toEqual(plans.map(p => p.title).sort())
    expect(new Set(all.map(t => t.conversationId)).size, 'Fiecare agent are conversația lui.').toBe(2)
    expect(all.every(t => !t.conversationId.includes(m.w.conversationId))).toBe(true)
    const items = (await view(app, m.w, 'library')).items
    expect(items.map((i: any) => i.label).sort()).toEqual(plans.map(p => p.title).sort())
    expect(m.fake.turns.every(t => t.model.includes(m.fake.modelId)), 'Agenții folosesc tot modelul local al Coordonatorului.').toBe(true)
    await evidence(info, 'taskuri', all)
  } finally { await m.fake.close() }
})
