import { test, expect } from '../fixtures/installed'
import { setup, attach, completed, messages, report, expectStoredBytes } from './areas/d'

test('T109 @P2 — Două documente păstrează identitatea și ordinea după trimitere', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await setup(app, 'T109')
  const a = Buffer.from('T109_FIRST\n'), b = Buffer.from('T109_SECOND\n')
  const first = await attach(app, w, 'T109-first.txt', 'text/plain', a)
  const second = await attach(app, w, 'T109-second.txt', 'text/plain', b)
  const prompt = 'Reply exactly T109_TWO_DOCUMENTS. Do not modify files or use network.'
  const entries = await completed(app, w, prompt)
  const saved = messages(entries).find(row => row.kind === 'user' && row.body === prompt)!
  expect(saved.attachments?.map(item => item.id)).toEqual([first.id, second.id])
  expect(saved.attachments?.map(item => item.fileName)).toEqual(['T109-first.txt', 'T109-second.txt'])
  await app.page.reload()
  const restored = messages(await report(app, w)).find(row => row.id === saved.id)!
  expect(restored.attachments).toEqual(saved.attachments)
  await expectStoredBytes(app, w, first.id, a)
  await expectStoredBytes(app, w, second.id, b)
})
