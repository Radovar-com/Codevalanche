import { test, expect } from '../fixtures/installed'
import { command, expectOk, memoryView, mission } from './areas/z-misiuni'

test('T694 @P2 @f:misiuni.instructiuni — Instrucțiuni salvate cu o revizie veche sunt refuzate; textul nou nu se pierde în tăcere', async ({ app }) => {
  const w = await mission(app, 'T694')
  const start = await memoryView(app, w)
  expectOk(await command(app, w, { action: 'instructions', expectedRevision: start.instructions.revision, text: 'Prima versiune.' }), 'prima')
  const stale = await command(app, w, { action: 'instructions', expectedRevision: start.instructions.revision, text: 'Scrisă peste, cu revizie veche.' })
  expect(stale.data?.ok).not.toBe(true)
  expect([400, 409]).toContain(stale.status)
  expect((await memoryView(app, w)).instructions.text).toBe('Prima versiune.')
})
