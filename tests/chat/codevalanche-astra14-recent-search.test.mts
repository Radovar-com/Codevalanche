import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCrossWorkspaceSearchResults } from '../../app/studio/_components/codevalancheStudioConversationData.ts'

const workspace = { id: 'w', name: 'Search' } as any
const conversations = Array.from({ length: 2000 }, (_, i) => ({ id: `c${i}`, title: `Conversation ${i}`, workspaceId: 'w', updatedAt: new Date(Date.UTC(2026, 8, 1) + i * 60000).toISOString() })) as any[]

test('recent search formats only the 30 returned conversations and preserves input order', (t) => {
  const original = Intl.DateTimeFormat
  let constructions = 0
  t.mock.method(Intl, 'DateTimeFormat', new Proxy(original, {
    construct(target, args) { constructions++; return Reflect.construct(target, args) },
  }))
  const result = buildCrossWorkspaceSearchResults({workspaceConversations: [{workspace, conversations}], reports: {}, query: '  '})
  assert.equal(result.length, 30)
  assert.equal(result[0].conversation.id, 'c1999')
  assert.equal(result[29].conversation.id, 'c1970')
  assert.equal(conversations[0].id, 'c0')
  assert.ok(result.every(r => r.snippet.length > 0 && r.matchedEntryId === null && r.workspace === workspace))
  assert.ok(constructions <= 60, `discarded results must not allocate date formatters: ${constructions}`)
})

test('recent search retains stable equal-date ordering across workspaces and accepts empty input', () => {
  const one = { ...conversations[0], id: 'first' }
  const two = { ...conversations[0], id: 'second' }
  const result = buildCrossWorkspaceSearchResults({workspaceConversations: [{workspace, conversations: [one]}, {workspace: {...workspace, id:'other'}, conversations: [two]}], reports: {}, query: ''})
  assert.deepEqual(result.map(r => r.conversation.id), ['first', 'second'])
  assert.deepEqual(buildCrossWorkspaceSearchResults({workspaceConversations: [], reports: {}, query: ''}), [])
})
