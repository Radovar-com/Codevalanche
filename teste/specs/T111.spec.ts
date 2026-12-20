import { test, expect } from '../fixtures/installed'
import { setup, pasted, paste, mainInput } from './areas/d'

test('T111 @P2 — Cardul textului lipit supraviețuiește reîncărcării fără trunchiere', async ({ app }) => {
  const w = await setup(app, 'T111')
  const text = pasted('T111')
  await paste(app, text)
  await app.page.reload()
  await expect(app.page.getByTestId('studio-composer-pasted-text-card')).toHaveAttribute('data-attachment-state', 'ready')
  await app.page.getByTestId('studio-composer-pasted-text-show-in-field').click()
  await expect(mainInput(app)).toHaveValue(text)
  expect(new URL(app.page.url()).searchParams.get('conversationId')).toBe(w.conversationId)
})
