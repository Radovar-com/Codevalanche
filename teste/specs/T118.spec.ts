import { test, expect } from '../fixtures/installed'
import { holdQueue, enqueue, queued, queueBubble, queueBubbles, holdQueuedMessagesForEditing, expectQueueHeld } from './areas/d'

test('T118 @P2 — Mută primul la rând persistă ordinea serverului', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, runId } = await holdQueue(app, 'T118')
  const first = 'T118_FIRST_WAITING', second = 'T118_SECOND_WAITING'
  await enqueue(app, w, first)
  await enqueue(app, w, second)
  const before = await holdQueuedMessagesForEditing(app, w, runId, 'T118')
  const secondId = before.rows.find(row => row.payload.body === second)!.rowId
  const menu = queueBubble(app, second).getByTestId('codevalanche-mid-run-message-menu-trigger')
  await expect(menu, 'Mesajul ținut pe loc după Stop trebuie să ofere Mută primul.').toBeVisible()
  await menu.click()
  await app.page.getByTestId('codevalanche-mid-run-message-menu-make-next').click()
  await expect.poll(async () => (await queued(app, w)).rows.map(row => row.payload.body)).toEqual([second, first])
  expect((await queued(app, w)).rows[0]!.rowId).toBe(secondId)
  await expectQueueHeld(app, w, runId, 'T118')
  await app.page.reload()
  await expect(queueBubbles(app)).toHaveCount(2)
  expect((await queued(app, w)).rows.map(row => row.payload.body)).toEqual([second, first])
  await expect(queueBubbles(app).nth(0)).toContainText(second)
  await expect(queueBubbles(app).nth(1)).toContainText(first)
  await expectQueueHeld(app, w, runId, 'T118')
})
