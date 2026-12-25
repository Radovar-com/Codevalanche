import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODEVALANCHE_AGENT_RESTART_CLOSED_APPROVAL_REASONS,
  findCodevalancheAgentStudioRestartClosedApproval,
} from '../../lib/agent/codevalancheAgentStudioPendingApproval.ts'
import { CODEVALANCHE_AGENT_EXPIRED_NATIVE_REQUEST_REASON } from '../../lib/agent/codevalancheAgentRunOwner.ts'
import { createEmptyCodevalancheAgentRunState, reduceCodevalancheAgentRunState, type CodevalancheAgentEvent } from '../../lib/agent/codevalancheAgentPlatformKernel.ts'
import { buildCodevalancheAgentStudioProjection } from '../../lib/agent/codevalancheAgentStudioProjection.ts'
import { buildCodevalancheResponseTimelineParts } from '../../app/studio/_components/codevalancheResponseTimelineModel.ts'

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

// Dec 2026: "Allow once" on a card kept over a restart starts a new turn, and the agent asks again
// before it acts. The identical second card read as "the button did nothing".
function cardOf(...closing: Array<[string, unknown]>) {
  const steps: Array<[string, unknown]> = [
    ['run.started', { actor: { id: 'local-user', kind: 'local_user' }, permissionSnapshot: [], workspace: { id: 'cws', rootRef: 'local:C:\\w' } }],
    ['tool.requested', { toolCallId: 't1', capabilityId: 'external_agent.run', providerId: 'external-agent', input: {} }],
    ['tool.started', { toolCallId: 't1', capabilityId: 'external_agent.run', providerId: 'external-agent' }],
    ['approval.requested', { ...requested.payload, grant: 'ask', boundary: 'provider', toolCallId: 't1' }],
    ...closing,
  ]
  const events = steps.map(([kind, payload], index) => ({ v: 1, runId: 'run_restart', seq: index + 1,
    ts: new Date(Date.UTC(2026, 11, 23, 10, 0, index)).toISOString(), kind, payloadV: 1, payload })) as unknown as CodevalancheAgentEvent[]
  const state = events.reduce(reduceCodevalancheAgentRunState, createEmptyCodevalancheAgentRunState())
  const projection = buildCodevalancheAgentStudioProjection({ state, events })
  const card = buildCodevalancheResponseTimelineParts({ projection, runningElapsedMs: null, showLiveStatus: true,
    runningReviewCompare: null, workspaceRevisionNotice: null } as never).find(part => part.kind === 'approval')
  assert.ok(card?.kind === 'approval')
  return card
}

test('a card kept over a restart says the agent may ask once more; a live card does not', () => {
  assert.equal(cardOf().detail, null)
  const kept = cardOf(['approval.rejected', { ...closed.payload, toolCallId: 't1' }],
    ['tool.failed', { toolCallId: 't1', error: { code: 'external_agent_interrupted_by_runtime_restart', message: 'interrupted', retryable: true } }])
  assert.equal(kept.commandPreview, 'index.html')
  assert.match(kept.detail ?? '', /may ask you once more/u)
})
