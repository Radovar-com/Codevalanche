import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, ERROR_CODE, L } from './areas/z-setari-ui'

const CONVERSATION = [{
  id: 'conv-t747', title: 'T747 din ChatGPT ăîșț', create_time: 1_700_000_000, update_time: 1_700_000_001, current_node: 'b',
  mapping: {
    a: { id: 'a', parent: null, children: ['b'], message: { id: 'a', author: { role: 'user' }, create_time: 1_700_000_000, content: { content_type: 'text', parts: ['Salut T747'] } } },
    b: { id: 'b', parent: 'a', children: [], message: { id: 'b', author: { role: 'assistant' }, create_time: 1_700_000_001, content: { content_type: 'text', parts: ['Bună! Răspuns T747'] } } },
  },
}]

test('T747 @P2 @f:setari.import — Import › Export ChatGPT: cale goală, cale inexistentă, fișier stricat sunt refuzate în cuvinte clare (fără cod de eroare); un conversations.json bun se importă', async ({ app }) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 't747-'))
  const good = path.join(dir, 'conversations.json'), bad = path.join(dir, 'stricat.json')
  await fs.writeFile(good, JSON.stringify(CONVERSATION), 'utf8')
  await fs.writeFile(bad, '{ nu e json', 'utf8')
  try {
    const scope = await openSection(app, 'import')
    const field = scope.getByLabel(L('ChatGPT export file path', 'Calea fișierului de export ChatGPT'))
    const go = field.locator('xpath=ancestor::div[1]').getByRole('button', { name: L('Import', 'Importă') })
    const outcome = async () => (await scope.innerText())
    await field.fill('   ')
    await go.click()
    await expect(scope.getByText(L('Enter the path to conversations.json or the export .zip from ChatGPT.', 'Introdu calea către conversations.json sau exportul .zip din ChatGPT.'))).toBeVisible()
    for (const p of [path.join(dir, 'nu-exista.json'), bad, 'relativ\\conversations.json']) {
      await field.fill(p)
      await go.click()
      await expect(go).toBeEnabled({ timeout: 30_000 })
      await expectNoRawText(scope, `refuz pentru ${path.basename(p)}`)
      expect(await outcome(), `Mesajul pentru ${path.basename(p)} nu are voie să arate un cod de eroare (regula: fără coduri brute).`).not.toMatch(ERROR_CODE)
    }
    await field.fill(good)
    await go.click()
    await expect(go).toBeEnabled({ timeout: 60_000 })
    await expectNoRawText(scope, 'după importul bun')
    expect(await outcome()).not.toMatch(ERROR_CODE)
    // Istoricul importurilor se deschide și se închide.
    const history = scope.getByRole('button', { name: L('Import history', 'Istoricul importurilor') })
    if (await history.count()) {
      await history.click()
      await expect(history).toHaveAttribute('aria-expanded', 'true')
      await history.click()
      await expect(history).toHaveAttribute('aria-expanded', 'false')
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
