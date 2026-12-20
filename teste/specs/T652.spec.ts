import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T652 @P2 @f:setari.quick-ask @f:setari.document — Scurtătura Quick Ask: combinațiile periculoase revin la Ctrl+Alt+Space', async ({ app }, info) => {
  const fallback = { shortcut: 'Ctrl+Alt+Space' }
  for (const bad of ['Ctrl+Space', 'Alt+F4', 'F5', 'Ctrl+Alt+K', 'Ctrl+Ctrl+X', 'Ctrl+Shift', 'Ctrl+Shift+Enter', '', '🙂']) {
    await expectCorrected(app, info, 'quickAsk', { shortcut: bad }, fallback)
  }
  await expectCorrected(app, info, 'quickAsk', { shortcut: 'ctrl+shift+k' }, { shortcut: 'Ctrl+Shift+K' })
  await expectCorrected(app, info, 'quickAsk', { shortcut: 'Ctrl+F5' }, { shortcut: 'Ctrl+F5' })
  await writeChange(app, patchBlock('quickAsk', { enabled: true, shortcut: 'Ctrl+Shift+K' }))
  await expectPersisted(app, 'quickAsk', { enabled: true, shortcut: 'Ctrl+Shift+K' })
})
