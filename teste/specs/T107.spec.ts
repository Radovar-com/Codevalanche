import { test, expect } from '../fixtures/installed'
import { setup, attach, completed, messages } from './areas/d'
import { expectFile } from '../lib/user-journeys'

test('T107 @P2 — Documentul atașat ajunge la agent cu octeții originali', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await setup(app, 'T107')
  const bytes = Buffer.from('T107_ATTACHED_CONTENT_șțâîă\n', 'utf8')
  const upload = await attach(app, w, 'T107-context.txt', 'text/plain', bytes)
  const prompt = 'Read the attached T107-context.txt and create T107-copy.txt containing its exact UTF-8 contents. Do not install anything or access network. Reply briefly.'
  const entries = await completed(app, w, prompt)
  const user = messages(entries).find(row => row.kind === 'user' && row.body === prompt)!
  expect(user.attachments).toHaveLength(1)
  expect(user.attachments![0]).toMatchObject({ id: upload.id, fileName: upload.fileName, sizeBytes: bytes.length, kind: 'document' })
  await expectFile(app, w, 'T107-copy.txt', bytes.toString('utf8'))
})
