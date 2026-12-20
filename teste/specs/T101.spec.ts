import { test, expect } from '../fixtures/installed'
import { source, openSide, report, content, messages, side } from './areas/d'

test('T101 @P2 — Side chat copiază mesajele și păstrează sursa reală', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, entries } = await source(app, 'T101')
  const child = await openSide(app, w)
  const copied = await report(app, child)
  expect(content(copied)).toEqual(content(entries))
  expect(messages(copied).length).toBeGreaterThanOrEqual(2)
  expect(messages(copied).every(row => row.origin?.taskId === w.conversationId)).toBe(true)
  await expect(side(app)).toContainText(messages(entries).find(row => row.kind === 'agent')!.body)
  expect(content(await report(app, w))).toEqual(content(entries))
})
