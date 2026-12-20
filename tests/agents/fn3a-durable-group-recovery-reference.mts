/**
 * Unchanged TS recovery acting on a journal the native writer left behind in the
 * middle of a group commit (1.1.85.3): one transaction that covers several events.
 * Driven by `group_commit_tests::typescript_recovery_accepts_a_native_group_transaction`.
 */
import '../_helpers/codevalancheTestSandboxIsolate.mts'
import fs from 'node:fs'
import { readCodevalancheAgentDurableEventLogManifest, resolveCodevalancheAgentDurableEventLogPaths } from '../../lib/agent/codevalancheAgentDurableEventLog.ts'
import { recoverCodevalancheAgentDurableEventTransactionIfPresent } from '../../lib/agent/codevalancheAgentDurableEventLogTransaction.ts'

const input = JSON.parse(fs.readFileSync(0, 'utf8'))
try {
  const paths = resolveCodevalancheAgentDurableEventLogPaths(input.root)
  const manifest = readCodevalancheAgentDurableEventLogManifest(input.root)
  recoverCodevalancheAgentDurableEventTransactionIfPresent({ paths, manifest })
  const anchor = JSON.parse(fs.readFileSync(paths.anchorPath, 'utf8'))
  console.log(JSON.stringify({ ok: true, eventCount: anchor.eventCount, transactionLeft: fs.existsSync(paths.transactionPath) }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
}
