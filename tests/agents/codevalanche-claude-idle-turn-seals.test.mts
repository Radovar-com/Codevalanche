import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createClaudeCliTurnJournalHooks } from '../../compat/motor-node/retained-claude/lib/desktop/claudeCliTurnJournalHooks.ts'
import { beginAgentTurnJournalSession } from '../../lib/desktop/agentTurnJournalLifecycle.ts'

// Sol, 1.1.17 (3 Nov 2026): an Edit turn ended with its Claude child kept for the
// next message, and the turn had no Undo. The kept child held the turn open
// until the next message, so its changes were never counted.
test('a kept child with no background work seals its turn at once, and the next message hands off from the idle interval', async () => {
  let bytes = 'before edit'
  const images = new Map<string, { before: string; after?: string }>()
  const handoffs: Array<[string, string]> = []
  const raw = (id: string) => ({ finish: async () => { images.get(id)!.after = bytes } })
  const port = {
    begin: async ({ runId }: { runId: string }) => { images.set(runId, { before: bytes }); return raw(runId) },
    handoff: async ({ runId, previousRunId }: { runId: string; previousRunId: string }) => {
      handoffs.push([previousRunId, runId]); images.get(previousRunId)!.after = bytes; images.set(runId, { before: bytes }); return raw(runId)
    },
  }
  const journal = await beginAgentTurnJournalSession({ runId: 'edit-run', workspaceRoot: '/idle', env: {}, journal: port })
  const child = new EventEmitter()
  const hooks = createClaudeCliTurnJournalHooks({ journal, trace: () => {} })
  hooks.bindChild(child as never)
  bytes = 'after edit'
  journal.park!(child as never)
  await hooks.sealIdle()
  await journal.finish({ processUnsettled: true })
  assert.deepEqual(images.get('edit-run'), { before: 'before edit', after: 'after edit' }, 'the edit turn is complete, so its Undo shows')
  const idle = hooks.currentRunId()!
  assert.match(idle, /^idle-/u)

  const next = await beginAgentTurnJournalSession({ runId: 'next-run', workspaceRoot: '/idle', env: {}, journal: port, deferBegin: true })
  await hooks.adoptRun(next, 'next-run', 'edit-run', child as never, false)
  assert.deepEqual(handoffs.at(-1), [idle, 'next-run'])
  assert.equal(hooks.currentRunId(), 'next-run')
})

test('the session process seals only a child it keeps with no background work', () => {
  const source = readFileSync(new URL('../../lib/desktop/claudeCliSessionProcess.ts', import.meta.url), 'utf8')
  assert.match(source, /input\.turnJournal\?\.park\?\.\(current\)\n\s+if \(live\.length === 0\) void journalHooks\?\.sealIdle\(\)/u)
})
