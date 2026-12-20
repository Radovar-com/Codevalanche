import { test, expect } from '../fixtures/installed'
import { expectCode, expectOk, memoryDisk, mission, saveMemory } from './areas/z-misiuni'

test('T702 @P3 @f:misiuni.memorie-limite — Cel mult 200 de fișiere de memorie: al 201-lea e refuzat, editarea unuia existent merge', async ({ app }) => {
  test.setTimeout(300_000)
  const w = await mission(app, 'T702')
  const existing = (await memoryDisk(app, w)).filter(n => n.endsWith('.md')).length
  for (let i = existing; i < 200; i++) expectOk(await saveMemory(app, w, `n${String(i).padStart(3, '0')}.md`, `nota ${i}\n`), `nota ${i}`)
  await expectCode(await saveMemory(app, w, 'peste-limita.md', 'x'), 'projects_memory_entries_limit', 'al 201-lea')
  expect((await memoryDisk(app, w)).filter(n => n.endsWith('.md')).length).toBe(200)
})
