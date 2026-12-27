import '../_helpers/r08-module-loader/register.mts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
const { readAgentChatRunAfterAnswer: afterAnswer } = await import('../../app/studio/_components/containers/agentChatRunReadAfterAnswer.ts')
const { buildAgentChatSubmittedAttachmentCleanup: submitted } = await import('../../app/studio/_components/containers/agentChatSubmittedAttachmentCleanup.ts')
const { resolveAgentChatWorkspaceRevisionSensitiveBaseline: baseline } = await import('../../app/studio/_components/containers/agentChatWorkspaceRevisionBaseline.ts')
const { buildAgentChatWorkspaceRevisionTransition: transition } = await import('../../app/studio/_components/containers/agentChatWorkspaceRevisionTransition.ts')
const { withAgentChatApprovalActionFeedback: feedback } = await import('../../app/studio/_components/containers/agentChatApprovalActionFeedback.ts')
const clipboard = await import('../../app/studio/_components/codevalancheStudioChatClipboard.ts')
const presentation = await import('../../app/studio/_components/containers/codevalancheDesktopHarnessPresentation.ts')
const { projectCodevalancheStudioComposerQuoteSources: quotes } = await import('../../app/studio/_components/codevalancheStudioComposerQuoteSources.ts')
const power = await import('../../lib/desktop/codevalancheDesktopPowerClient.ts')

function globalValue(t: any, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name) })
}

test('post-answer read reuses only the matching poll and falls back after errors or wrong runs', async () => {
  const valid = { ok: true, projection: { runId: 'r' } } as any, whole = { ok: true, projection: { runId: 'r' }, source: 'whole' } as any
  let reads = 0
  const input = { runId: 'r', readWholeRun: async () => { reads++; return whole } }
  assert.equal(await afterAnswer({ ...input, poll: { runId: 'r', read: async () => valid } }), valid)
  assert.equal(reads, 0)
  for (const read of [async () => null, async () => { throw Error('poll failed') }, async () => ({ ok: true, projection: { runId: 'other' } } as any), async () => ({ ok: false, projection: { runId: 'r' } } as any)]) assert.equal(await afterAnswer({ ...input, poll: { runId: 'r', read } }), whole)
  assert.equal(await afterAnswer({ ...input, poll: null }), whole)
  await assert.rejects(afterAnswer({ ...input, poll: null, readWholeRun: async () => { throw Error('whole failed') } }), /whole failed/)
})

test('submitted attachment cleanup removes only submitted identities and nonempty previews', () => {
  assert.equal(submitted({ attachments: [], nextBatchId: 'next' }), null)
  const attachments = [{ localId: 'a', previewUrl: 'blob:a' }, { localId: 'b', previewUrl: '' }]
  assert.deepEqual(submitted({ attachments, nextBatchId: 'next' }), { submittedLocalIds: ['a', 'b'], previewUrls: ['blob:a'], nextBatchId: 'next' })
  assert.equal(attachments.length, 2)
})

test('revision baseline prioritizes pending submission, active draft, then queued work', () => {
  const work = { agentPrompt: '', pendingAttachmentCount: 0, pendingPrompt: null, queuedPrompts: [{ workspaceRevision: 'queued' }] }
  assert.equal(baseline({ work, activeDraftRevision: 'draft' }), 'queued')
  assert.equal(baseline({ work: { ...work, pendingPrompt: { workspaceRevision: ' pending ' } }, activeDraftRevision: 'draft' }), 'pending')
  assert.equal(baseline({ work: { ...work, agentPrompt: 'unsaved' }, activeDraftRevision: 'draft' }), 'draft')
  assert.equal(baseline({ work: { ...work, pendingAttachmentCount: 1 }, activeDraftRevision: 'draft' }), 'draft')
  assert.equal(baseline({ work: { ...work, queuedPrompts: [{ workspaceRevision: ' ' }] }, activeDraftRevision: 'draft' }), 'draft')
})

test('revision transition fences stale observations and distinguishes draft conflict from running rebase', () => {
  const input = { currentWorkspaceId: 'w', observedWorkspaceId: 'w', currentRevision: 'new', currentUpdatedAt: '2026-01-02', latestObservedUpdatedAt: '2026-01-01', activeDraftWorkspaceRevision: 'old', isRunningAgent: false, work: { agentPrompt: '', pendingAttachmentCount: 0, pendingPromptCreatedAt: null, queuedPromptCount: 0 } }
  assert.equal(transition(input).kind, 'apply_revision')
  assert.equal(transition({ ...input, observedWorkspaceId: 'other' }).kind, 'workspace_changed')
  assert.equal(transition({ ...input, currentUpdatedAt: '2025-01-01' }).kind, 'ignore_older_observation')
  assert.equal(transition({ ...input, activeDraftWorkspaceRevision: 'new' }).kind, 'clear_matching_notice')
  assert.equal(transition({ ...input, isRunningAgent: true }).kind, 'rebase_running_agent')
  assert.deepEqual(transition({ ...input, work: { ...input.work, agentPrompt: 'unsaved' } }), { kind: 'raise_notice', previousRevision: 'old', currentRevision: 'new', updatedAt: '2026-01-02' })
})

test('approval feedback never retries unknown delivery and suppresses errors after an authority change', async () => {
  let calls = 0, current = true, serverRun = 'r', controller: unknown = {}, shown: unknown[] = []
  const fail = async () => { calls++; throw Error('delivery unknown') }
  const actions = { handleSubmitDesktopAgentUserQuestion: fail, handleApproveDesktopAgentApproval: fail, handleDenyDesktopAgentApproval: fail, other: 42 } as any
  const authority = { captureModelAuthorityTicket: () => 'ticket', isModelAuthorityTicketCurrent: () => current, activeStudioRunRegistry: { getServerRunId: () => serverRun, getController: () => controller }, activeConversationKey: 'c', runId: 'r' } as any
  const protectedActions = feedback(actions, value => shown.push(value), authority)
  await protectedActions.handleApproveDesktopAgentApproval('approval', 'once')
  assert.equal(calls, 1); assert.equal(shown.length, 1); assert.ok(shown[0])
  current = false; await protectedActions.handleDenyDesktopAgentApproval('approval', 'once'); assert.equal(shown.length, 1)
  current = true; serverRun = 'other'; await protectedActions.handleSubmitDesktopAgentUserQuestion({} as any); assert.equal(shown.length, 1)
  assert.equal((protectedActions as any).other, 42)
})

test('clipboard normalization preserves files, deduplicates transfers and rejects unusable fallback images', async t => {
  const a = new File(['text'], 'a.txt', { type: 'text/plain' }), b = new File([new Uint8Array(5000)], 'b.png', { type: 'image/png' }), tiny = new File(['x'], 'tiny.png', { type: 'image/png' })
  const transfer = { files: [a], items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => a }, { kind: 'file', getAsFile: () => null }, { kind: 'file', getAsFile: () => b }] } as any
  assert.deepEqual(clipboard.extractClipboardAttachmentFiles(transfer), [a, b])
  assert.deepEqual(clipboard.mergeClipboardFiles([a], [a, b]), [a, b])
  const original = [a, b]; assert.equal(await clipboard.normalizeClipboardAttachmentFiles(original), original)
  globalValue(t, 'navigator', { clipboard: { read: async () => [{ types: ['text/plain', 'image/png'], getType: async () => new Blob([new Uint8Array(5000)], { type: 'image/png' }) }] } })
  const normalized = await clipboard.normalizeClipboardAttachmentFiles([a, tiny])
  assert.equal(normalized.length, 2); assert.equal(normalized[0], a); assert.equal(normalized[1].name, 'clipboard.png'); assert.equal(normalized[1].size, 5000)
  assert.deepEqual(await clipboard.filterUsefulClipboardFallbackImages([a, tiny, b]), [b])
  ;(globalThis.navigator as any).clipboard.read = async () => { throw Error('permission denied') }
  await assert.rejects(clipboard.readNavigatorClipboardImageFiles(), /permission denied/)
})

test('harness presentation reads explicit answers before the latest matching timeline row', () => {
  assert.equal(presentation.isCodevalancheDesktopCodexModelId('codex:gpt-5'), true)
  for (const id of ['gpt-5', '', 'unknown:model']) assert.equal(presentation.isCodevalancheDesktopCodexModelId(id), false)
  assert.equal(presentation.extractCodevalancheDesktopCodexAssistantMessage({ assistantMessage: ' actual ', timeline: [] } as any), 'actual')
  assert.equal(presentation.extractCodevalancheDesktopCodexAssistantMessage({ assistantMessage: '', timeline: [{ label: 'Codex message', detail: 'Codex message: first' }, { label: 'Other', detail: 'ignored' }, { label: 'Codex message', detail: 'Codex message: last' }] } as any), 'last')
  assert.equal(presentation.extractCodevalancheDesktopCodexAssistantMessage({ timeline: [] } as any), null)
})

test('composer quote sources keep the displayed steer piece and skip user-only turns', () => {
  const turns = [{ id: 'piece', role: 'assistant', body: 'piece text', steerSegment: {} }, { localEntry: { id: 'local', role: 'assistant', body: 'local text' } }, { serverEntry: { id: 'server', kind: 'agent', body: 'server text' } }, { localEntry: { role: 'user' } }, {}] as any
  assert.deepEqual(quotes(turns), [{ messageId: 'piece', role: 'assistant', text: 'piece text' }, { messageId: 'local', role: 'assistant', text: 'local text' }, { messageId: 'server', role: 'assistant', text: 'server text' }])
  assert.deepEqual(quotes([]), [])
})

test('desktop power client handles absent bridge, successful delivery and transport exceptions', async t => {
  globalValue(t, 'window', undefined)
  assert.equal(power.isCodevalancheDesktopPowerSurfaceAvailable(), false)
  assert.equal((await power.readCodevalancheDesktopPowerStatus()).ok, false)
  assert.deepEqual(await power.publishCodevalancheDesktopPowerActivity([]), { ok: false })
  assert.deepEqual(await power.openCodevalancheDesktopWindowsPowerSettings(), { ok: false, error: 'unavailable' })
  power.subscribeCodevalancheDesktopPowerEvents(() => {})()
  const claims = [{ kind: 'agent', workId: 'r' }] as any, events: unknown[] = []
  let unsubscribe = false
  const status = {
    type: 'status', held: true, activeTaskCount: 1, lidCloseAction: 'sleep', powerSource: 'dc',
    capabilities: { systemRequiredRequest: true, lidPolicyRead: true }, scope: 'system_required_only',
    preventsIdleSleep: true, preventsDisplaySleep: false, overridesManualSleep: false, overridesLidClose: false,
    overridesShutdown: false, overridesLowBattery: false, overridesPolicy: false, executesWhileSuspended: false,
  }
  const bridge = { getStatus: async () => ({ ok: true, activeTaskCount: 1, status, authorityAvailable: true, holdReason: 'holding', activityState: 'active' }), publishActivity: async (value: unknown) => { assert.equal(value, claims); return { ok: true } }, openWindowsPowerSettings: async () => ({ ok: true, uri: 'ms-settings:powersleep', mutatedPowerPlan: false }), onEvent: (cb: (x: unknown) => void) => { cb({ type: 'sleepInterruption', suspendedAtMs: 1, resumedAtMs: 2, activeTaskCountAtSuspend: 1, executedWhileSuspended: false, reconciled: true }); return () => { unsubscribe = true } } }
  ;(globalThis as any).window = { codevalancheDesktop: { power: bridge } }
  assert.equal(power.isCodevalancheDesktopPowerSurfaceAvailable(), true)
  assert.equal((await power.readCodevalancheDesktopPowerStatus()).ok, true)
  assert.deepEqual(await power.publishCodevalancheDesktopPowerActivity(claims), { ok: true })
  assert.deepEqual(await power.openCodevalancheDesktopWindowsPowerSettings(), { ok: true, uri: 'ms-settings:powersleep', mutatedPowerPlan: false })
  power.subscribeCodevalancheDesktopPowerEvents(x => events.push(x))(); assert.equal(unsubscribe, true); assert.equal(events.length, 1)
  for (const method of Object.keys(bridge)) (bridge as any)[method] = () => { throw Error('bridge unavailable') }
  assert.equal((await power.readCodevalancheDesktopPowerStatus()).ok, false)
  assert.deepEqual(await power.publishCodevalancheDesktopPowerActivity(claims), { ok: false })
  assert.deepEqual(await power.openCodevalancheDesktopWindowsPowerSettings(), { ok: false, error: 'open_failed' })
  power.subscribeCodevalancheDesktopPowerEvents(() => {})()
})

test('studio interactive signal latches once even when fetch throws synchronously', async t => {
  const module = await import('../../lib/desktop/codevalancheDesktopStudioInteractiveClient.ts')
  let calls = 0
  t.mock.method(globalThis, 'fetch', () => { calls++; throw Error('offline') })
  assert.equal(module.reportCodevalancheDesktopStudioInteractiveToSidecar(), true)
  assert.equal(module.reportCodevalancheDesktopStudioInteractiveToSidecar(), false)
  assert.equal(calls, 1)
})

test('approval feedback fences controller changes while a request is still awaiting delivery', async () => {
  const errors: unknown[] = [], firstController = {}, secondController = {}
  let controller: unknown = firstController, finish!: () => void, calls = 0
  const gate = new Promise<void>(resolve => { finish = resolve })
  const action = async () => { calls++; await gate; throw Error('unknown delivery') }
  const actions = { handleApproveDesktopAgentApproval: action, handleDenyDesktopAgentApproval: action, handleSubmitDesktopAgentUserQuestion: action } as any
  const authority = { captureModelAuthorityTicket: () => 'ticket', isModelAuthorityTicketCurrent: () => true, activeStudioRunRegistry: { getServerRunId: () => 'r', getController: () => controller }, activeConversationKey: 'c', runId: 'r' } as any
  const guarded = feedback(actions, error => errors.push(error), authority)
  const pending = guarded.handleApproveDesktopAgentApproval('a', 'once')
  controller = secondController; finish(); await pending
  assert.equal(calls, 1); assert.deepEqual(errors, [])
})
