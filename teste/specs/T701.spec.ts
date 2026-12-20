import { test, expect } from '../fixtures/installed'
import { expectOk, memoryFile, memoryView, mission, saveMemory, command } from './areas/z-misiuni'

test('T701 @P2 @f:misiuni.izolare @f:misiuni.memorie — Memoria și instrucțiunile unei misiuni nu apar în altă misiune', async ({ app }) => {
  const a = await mission(app, 'T701A')
  const b = await mission(app, 'T701B')
  expectOk(await saveMemory(app, a, 'secret-a.md', 'Doar în A\n'), 'memorie A')
  const startA = await memoryView(app, a)
  expectOk(await command(app, a, { action: 'instructions', expectedRevision: startA.instructions.revision, text: 'Regula lui A' }), 'instrucțiuni A')
  const viewB = await memoryView(app, b)
  expect(JSON.stringify(viewB)).not.toContain('Doar în A')
  expect(viewB.instructions.text).not.toBe('Regula lui A')
  expect((viewB.topics ?? []).map((t: any) => t.name)).not.toContain('secret-a.md')
  const cross = await memoryFile(app, b, 'secret-a.md')
  expect(cross.data?.view ?? null).toBeNull()
})
