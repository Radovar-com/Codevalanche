import { test, expect } from '../fixtures/installed'
import { command, expectCode, expectOk, memoryView, mission } from './areas/z-misiuni'

test('T693 @P2 @f:misiuni.instructiuni — Instrucțiuni: 12.000 de caractere cu diacritice merg, 12.001 sunt refuzate', async ({ app }) => {
  const w = await mission(app, 'T693')
  const start = await memoryView(app, w)
  const ok = 'é'.repeat(12_000)
  expectOk(await command(app, w, { action: 'instructions', expectedRevision: start.instructions.revision, text: ok }), '12.000')
  const mid = await memoryView(app, w)
  expect(mid.instructions.text).toBe(ok)
  await expectCode(await command(app, w, { action: 'instructions', expectedRevision: mid.instructions.revision, text: ok + 'é' }), 'projects_command_invalid', '12.001')
  const after = await memoryView(app, w)
  expect(after.instructions.text).toBe(ok)
  expect(after.instructions.revision).toBe(mid.instructions.revision)
})
