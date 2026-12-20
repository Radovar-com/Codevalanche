import { test, expect } from '../fixtures/installed'
import { source, fork, conversations, report, content } from './areas/d'
import { openConversation } from '../lib/user-journeys'

test('T106 @P3 — Ramificarea unei ramuri păstrează părintele imediat', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, entries } = await source(app, 'T106')
  const child = await fork(app, w)
  await openConversation(app, child)
  const grandchild = await fork(app, child)
  expect(new Set([w.conversationId, child.conversationId, grandchild.conversationId]).size).toBe(3)
  const saved = await conversations(app, w)
  expect(saved.find(row => row.id === child.conversationId)?.forkedFromConversationId).toBe(w.conversationId)
  expect(saved.find(row => row.id === grandchild.conversationId)?.forkedFromConversationId).toBe(child.conversationId)
  for (const target of [w, child, grandchild]) expect(content(await report(app, target))).toEqual(content(entries))
  await app.page.reload()
  const durable = await conversations(app, w)
  // Opening a conversation legitimately updates readAt and its activity projection.
  // Compare the business identity and fork anchors, then reread every transcript.
  const stable = (rows: typeof durable) => rows.filter(row => [child.conversationId, grandchild.conversationId].includes(row.id))
    .map(row => ({ id: row.id, workspaceId: row.workspaceId, title: row.title, titleSource: row.titleSource,
      modelId: row.modelId, permissionMode: row.permissionMode, reasoningEffort: row.reasoningEffort,
      forkedFromConversationId: row.forkedFromConversationId, forkedFromMessageId: row.forkedFromMessageId,
      forkedFromRunId: row.forkedFromRunId, pinned: row.pinned }))
    .sort((left, right) => left.id.localeCompare(right.id))
  expect(stable(durable)).toEqual(stable(saved))
  for (const target of [w, child, grandchild]) expect(content(await report(app, target))).toEqual(content(entries))
})
