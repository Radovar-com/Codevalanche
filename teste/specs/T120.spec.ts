import { test, expect } from '../fixtures/installed'
import { holdQueue, enqueue, queued, attach, expectStoredBytes, queueBubble, queueBubbles, holdQueuedMessagesForEditing, expectQueueHeld } from './areas/d'

test('T120 @P2 — Eliminarea unui mesaj păstrează atașamentul vecinului din coadă', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, runId } = await holdQueue(app, 'T120')
  await enqueue(app, w, 'T120_REMOVE_ME')
  const bytes = Buffer.from('T120_ATTACHMENT_RETAINED_șț\n')
  const upload = await attach(app, w, 'T120-queued.txt', 'text/plain', bytes)
  await enqueue(app, w, 'T120_KEEP_WITH_FILE')
  const before = await holdQueuedMessagesForEditing(app, w, runId, 'T120')
  const retained = before.rows.find(row => row.payload.body === 'T120_KEEP_WITH_FILE')!
  expect(retained.payload.attachments.map(item => item.id)).toEqual([upload.id])
  const menu = queueBubble(app, 'T120_REMOVE_ME').getByTestId('codevalanche-mid-run-message-menu-trigger')
  await expect(menu, 'Mesajul ținut pe loc după Stop trebuie să ofere Delete.').toBeVisible()
  await menu.click()
  await app.page.getByTestId('codevalanche-mid-run-message-menu-delete').click()
  await expect.poll(async () => (await queued(app, w)).rows.map(row => row.payload.body)).toEqual(['T120_KEEP_WITH_FILE'])
  expect((await queued(app, w)).rows[0]).toEqual(retained)
  await expectQueueHeld(app, w, runId, 'T120')
  await app.page.reload()
  await expect(queueBubbles(app)).toHaveCount(1)
  expect((await queued(app, w)).rows[0]).toEqual(retained)
  await expectStoredBytes(app, w, upload.id, bytes)
  await expectQueueHeld(app, w, runId, 'T120')
})
