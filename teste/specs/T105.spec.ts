import { test, expect } from '../fixtures/installed'
import { source, fork, report, content, completed, conversations } from './areas/d'
import { openConversation } from '../lib/user-journeys'

test('T105 @P2 — Ramura continuă separat fără a rescrie conversația sursă', async ({ app }) => {
  test.setTimeout(360_000)
  const { w, entries } = await source(app, 'T105')
  const child = await fork(app, w)
  expect(content(await report(app, child))).toEqual(content(entries))
  await openConversation(app, child)
  await completed(app, child, 'Reply exactly T105_CHILD_ONLY. Do not use tools or modify files.')
  const childContent = content(await report(app, child))
  expect(childContent.slice(0, content(entries).length)).toEqual(content(entries))
  expect(childContent.some(row => row.body.includes('T105_CHILD_ONLY'))).toBe(true)
  expect(content(await report(app, w))).toEqual(content(entries))
  expect((await conversations(app, w)).find(row => row.id === child.conversationId)?.forkedFromConversationId).toBe(w.conversationId)
})
