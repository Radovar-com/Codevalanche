import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS,
  findCodevalancheAgentStudioRestartClosedApproval,
} from '../../lib/agent/codevalancheAgentStudioPendingApproval.ts'
import { CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON } from '../../lib/agent/codevalancheAgentRunOwner.ts'

// Sol, 1.1.17 (3 Nov 2026): a pending "Allow once" card was gone after the app
// reopened; only the interrupted-run card was left, so the answer could not be given.
const nativeRequest = { harnessId: 'claude-code', method: 'Write', title: 'Write project files', commandPreview: 'index.html' }
const requested = { kind: 'approval.requested', seq: 1, payload: { approvalId: 'native_claude_a', scope: 'fs.write', nativeRequest } }
const closed = { kind: 'approval.rejected', seq: 2, payload: { approvalId: 'native_claude_a', scope: 'fs.write', grant: 'deny', nativeRequest, reason: 'external_agent_interrupted_by_runtime_restart' } }
const state = (over: Record<string, unknown> = {}) => ({ status: 'interrupted', pendingApprovalIds: [], toolCalls: [], recovery: { uncertainToolCallId: 't1' }, ...over }) as never

test('a request the restart closed keeps its card while the interrupted run waits', () => {
  const card = findCodevalancheAgentStudioRestartClosedApproval(state(), [requested, closed] as never)
  assert.equal(card?.approvalId, 'native_claude_a')
  assert.equal(card?.scope, 'fs.write')
  assert.equal(card?.commandPreview, 'index.html')
})

test('no card once the person answered, the run was carried on, or the run is not interrupted', () => {
  const answered = { kind: 'approval.rejected', seq: 3, payload: { approvalId: 'native_claude_a', scope: 'fs.write', nativeRequest, reason: 'person' } }
  assert.equal(findCodevalancheAgentStudioRestartClosedApproval(state(), [requested, closed, answered] as never), null)
  assert.equal(findCodevalancheAgentStudioRestartClosedApproval(state({ recovery: { uncertainToolCallId: 't1', handoffRunId: 'run_next' } }), [requested, closed] as never), null)
  assert.equal(findCodevalancheAgentStudioRestartClosedApproval(state({ status: 'cancelled' }), [requested, closed] as never), null)
  const declined = { ...closed, payload: { ...closed.payload, reason: 'denied by the person' } }
  assert.equal(findCodevalancheAgentStudioRestartClosedApproval(state(), [requested, declined] as never), null)
})

test('both runtimes\' restart reasons are recognised', () => {
  assert.ok(CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS.has(CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON))
  assert.ok(CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS.has('external_agent_interrupted_by_runtime_restart'))
})
