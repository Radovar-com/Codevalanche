import { test, expect } from '../fixtures/installed'
import { holdQueue, enqueue, queued, mainInput, queueBubble, queueBubbles, holdQueuedMessagesForEditing, expectQueueHeld } from './areas/d'
import { ids } from '../lib/user-journeys'

test('T119 @P2 — Editarea unui mesaj din coadă păstrează rândul și vecinii', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, runId } = await holdQueue(app, 'T119')
  await enqueue(app, w, 'T119_ORIGINAL')
  await enqueue(app, w, 'T119_UNTOUCHED')
  const before = await holdQueuedMessagesForEditing(app, w, runId, 'T119')
  const original = before.rows.find(row => row.payload.body === 'T119_ORIGINAL')!
  const edit = queueBubble(app, 'T119_ORIGINAL').getByTestId('codevalanche-mid-run-message-edit')
  await expect(edit, 'Mesajul ținut pe loc după Stop trebuie să ofere Edit.').toBeVisible()
  await edit.click()
  await expect(mainInput(app)).toHaveValue('T119_ORIGINAL')
  await mainInput(app).fill('T119_EDITED_șț')
  await app.page.getByTestId(ids.send).click()
  await expect.poll(async () => (await queued(app, w)).rows.map(row => row.payload.body)).toEqual(['T119_EDITED_șț', 'T119_UNTOUCHED'])
  const after = await queued(app, w)
  expect(after.rows[0]!.rowId).toBe(original.rowId)
  expect(after.rows[0]!.revision).toBeGreaterThan(original.revision)
  expect(after.rows[1]).toEqual(before.rows[1])
  await expect(queueBubbles(app)).toHaveCount(2)
  await expect(mainInput(app)).toHaveValue('')
  await expectQueueHeld(app, w, runId, 'T119')
})
