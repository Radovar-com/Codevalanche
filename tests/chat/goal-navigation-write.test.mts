import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatGoalControl, type AgentChatGoalControlDeps } from "../../app/studio/_components/containers/agentChatGoalControl.ts"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function harness() {
  let scope = { workspaceId: "ws", conversationId: "a", visitGeneration: 1 }
  let stop: (() => Promise<void>) | undefined
  const posts: Array<{ conversationId: string; body: Record<string, unknown> }> = []
  const cancelled: string[] = [], feedback: unknown[] = [], pending: Array<string | null> = []
  const deps = {
    state: { pendingOperationId: null, retryIntent: null },
    captureScope: () => ({ ...scope }),
    isScopeCurrent: ticket => scope.workspaceId === ticket.workspaceId && scope.conversationId === ticket.conversationId
      && scope.visitGeneration === ticket.visitGeneration,
    readActiveGoal: () => ({ id: "goal-" + scope.conversationId, controlRevision: 3,
      runId: "run-" + scope.conversationId, updatedAt: "2026-09-16T00:00:00Z" }),
    readConversationId: () => scope.conversationId, readIsRunningAgent: () => !!stop,
    readIsRunActive: () => false, readDesktopRunId: () => "run-" + scope.conversationId,
    readCanCancelDesktopRun: () => true, hasBlockingExclusiveRun: () => false,
    stopActiveRun: async () => { await stop?.() },
    cancelDesktopRun: async () => { cancelled.push("run-" + scope.conversationId); return { status: "confirmed" } },
    setGoalActionPending: value => { pending.push(value) },
    setStudioFeedbackToast: toast => { feedback.push(toast) },
    setError: error => { if (error) feedback.push(error) },
    focusComposer: () => { feedback.push("focus") },
    postGoalAction: async (conversationId, body) => { posts.push({ conversationId, body }); return { ok: true } },
  } as AgentChatGoalControlDeps
  return {
    deps, get control() { return createAgentChatGoalControl(deps) }, posts, cancelled, feedback, pending,
    navigate(id: string) { scope = { ...scope, conversationId: id, visitGeneration: scope.visitGeneration + 1 } },
    stopWith(fn: () => Promise<void>) { stop = fn },
  }
}

test('goal controls finish on the initiating conversation after navigation', async () => {
  for (const action of ['pause', 'stop'] as const) {
    const h = harness(), interrupted = deferred<void>()
    h.stopWith(() => interrupted.promise)
    const pending = h.control.setActiveGoalControlState(action)
    h.navigate('b')
    interrupted.resolve()
    const result = await pending
    assert.equal(h.posts.length, 1)
    const [{ conversationId, body }] = h.posts
    assert.equal(conversationId, 'a')
    assert.equal(body.action, action + '_goal')
    assert.equal(body.goalId, 'goal-a')
    assert.equal(body.expectedControlRevision, 3)
    assert.equal(body.runId, 'run-a')
    assert.equal(typeof body.intentId, 'string')
    assert.equal(result?.interruption, 'pending')
    assert.deepEqual(h.cancelled, [])
    assert.deepEqual(h.feedback, [])
    assert.deepEqual(h.pending, [action])
  }
})

test('a draft goal follows its created conversation after navigation', async () => {
  const h = harness(), created = deferred<string | null>()
  h.navigate('draft-new')
  h.deps.createConversationForGoal = () => created.promise
  h.deps.openConversation = id => { h.feedback.push(id) }
  h.deps.placeGoalInComposer = () => { h.feedback.push('composer'); return true }
  const pending = h.control.setGoal('  Finish the parser  ')
  h.navigate('b')
  created.resolve('created-for-parser')
  assert.deepEqual(await pending, { ok: false })
  assert.deepEqual(h.posts, [{
    conversationId: 'created-for-parser',
    body: { action: 'set_goal', objective: 'Finish the parser' },
  }])
  assert.deepEqual(h.feedback, [])
  assert.deepEqual(h.pending, ['set'])
})

test('a superseded goal action stays superseded after navigation', async () => {
  const h = harness(), interrupted = deferred<void>()
  h.stopWith(() => interrupted.promise)
  const older = h.control.pauseActiveGoal()
  const newer = h.control.stopActiveGoal()
  h.navigate('b')
  interrupted.resolve()
  await Promise.all([older, newer])
  assert.deepEqual(h.posts.map(p => [p.conversationId, p.body.action]), [['a', 'stop_goal']])
  assert.deepEqual(h.feedback, [])
})

test('only the last objective for a draft is posted after navigation', async () => {
  const h = harness(), created = deferred<string | null>()
  h.navigate('draft-new')
  h.deps.createConversationForGoal = () => created.promise
  const older = h.control.setGoal('First')
  const newer = h.control.setGoal('Second')
  h.navigate('b')
  created.resolve('created')
  await Promise.all([older, newer])
  assert.deepEqual(h.posts, [{ conversationId: 'created', body: { action: 'set_goal', objective: 'Second' } }])
})

test('navigation while cancelling keeps a refusal binding and a confirmation targeted', async () => {
  for (const status of ['failed', 'confirmed'] as const) {
    const h = harness(), cancellation = deferred<{ status: typeof status }>()
    h.deps.cancelDesktopRun = () => cancellation.promise
    const pending = h.control.stopActiveGoal()
    h.navigate('b')
    cancellation.resolve({ status })
    assert.equal((await pending)?.interruption, status)
    assert.deepEqual(h.posts.map(p => p.conversationId), status === 'failed' ? [] : ['a'])
    assert.deepEqual(h.feedback, [])
  }
})

test('a later visit to the same conversation can supersede an interrupted command', async () => {
  const h = harness(), interrupted = deferred<void>()
  h.stopWith(() => interrupted.promise)
  const older = h.control.stopActiveGoal()
  h.navigate('b')
  h.navigate('a')
  await h.control.resumeActiveGoal()
  interrupted.resolve()
  await older
  assert.deepEqual(h.posts.map(p => [p.conversationId, p.body.action]), [['a', 'resume_goal']])
})

test('independent draft visits keep their own created conversations', async () => {
  const h = harness(), first = deferred<string | null>(), second = deferred<string | null>()
  h.navigate('draft-new')
  h.deps.createConversationForGoal = () => first.promise
  const older = h.control.setGoal('First')
  h.navigate('b')
  h.navigate('draft-new')
  h.deps.createConversationForGoal = () => second.promise
  const newer = h.control.setGoal('Second')
  first.resolve('first-created')
  await older
  assert.deepEqual(h.feedback, [])
  second.resolve('second-created')
  assert.equal((await newer).ok, true)
  assert.deepEqual(h.posts.map(p => [p.conversationId, p.body.objective]), [
    ['first-created', 'First'], ['second-created', 'Second'],
  ])
})
