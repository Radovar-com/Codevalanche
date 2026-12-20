import { test, expect } from '../fixtures/installed'
import { setup, pasted, paste, completed, messages, storedBytes, report } from './areas/d'
import { expectFile } from '../lib/user-journeys'

test('T112 @P2 — Agentul primește și ultimul rând al textului lipit', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await setup(app, 'T112')
  const text = pasted('T112')
  await paste(app, text)
  const prompt = 'Read the pasted-text attachment and create T112-last-line.txt containing only its last line, followed by one newline. Do not install anything or use network.'
  const entries = await completed(app, w, prompt)
  const user = messages(entries).find(row => row.kind === 'user' && row.body === prompt)!
  expect(user.attachments).toHaveLength(1)
  expect(Buffer.from(await storedBytes(app, w, user.attachments![0]!.id)).toString('utf8')).toBe(text)
  await expectFile(app, w, 'T112-last-line.txt', 'T112 FINAL_EXACT\n')
  await app.page.reload()
  expect(messages(await report(app, w)).find(row => row.id === user.id)?.attachments).toEqual(user.attachments)
})
