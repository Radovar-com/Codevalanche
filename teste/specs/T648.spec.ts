import { test, expect } from '../fixtures/installed'
import { patchBlock, readSettings, writeChange } from './areas/z-setari'

test('T648 @P3 @f:setari.general @f:setari.document — Instrucțiunile pentru titluri: caractere de control curățate, maxim 240 de caractere', async ({ app }) => {
  const sent = 'Titlu\tscurt\u0000\u0007 în română ăîșț 🙂 ' + 'x'.repeat(400)
  await writeChange(app, patchBlock('composer', { conversationTitleInstructions: sent }))
  const saved: string = (await readSettings(app)).settings.composer.conversationTitleInstructions
  expect([...saved].length).toBeLessThanOrEqual(240)
  expect(saved).not.toMatch(/[\u0000-\u001f\u007f]/u)
  expect(saved.startsWith('Titlu scurt în română ăîșț 🙂')).toBe(true)
  await app.restart()
  expect((await readSettings(app)).settings.composer.conversationTitleInstructions).toBe(saved)
})
