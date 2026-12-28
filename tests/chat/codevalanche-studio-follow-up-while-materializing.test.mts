// A message sent while New task is still becoming a conversation (contract
// CF05-materialize). The real submit admission, submit entry, follow-up queue
// actions, committed-render doors, chat reducer and durable queue client run
// together; the test controls the ports around them: creating the
// conversation, starting the run, which screen is committed, and the network
// to the queue.
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture, type AgentChatFollowUpPorts, type AgentChatSubmitAdmissionPorts } from "../_helpers/agentChatSubmitFixture.mts"
import type { StudioAction, StudioChatState, StudioState } from "../../app/studio/_state/studioReducer.ts"
import type { QueueAuthoritySnapshot } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

const { createInitialStudioChatState, reduceStudioChat } = await import("../../app/studio/_state/studioChatSlice.ts")
const { enqueueAgentChatQueuedPromptDurably } = await import("../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts")
const { createAgentChatCommittedFollowUpDoors } = await import("../../app/studio/_components/containers/agentChatMaterializingFollowUp.ts")
const { discardAgentChatLostFollowUp, readAgentChatLostFollowUps } = await import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
const { DRAFT_WORKSPACE_CONVERSATION_ID } = await import("../../lib/codevalanche/workspace/workspaceConversationTypes.ts")

const NEW_TASK = { workspaceId: "ws", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, conversationKey: `ws:${DRAFT_WORKSPACE_CONVERSATION_ID}`, selectedPath: null, projectContext: null }
const CREATED = { ...NEW_TASK, conversationId: "conv_created", conversationKey: "ws:conv_created" }
const OTHER = { ...NEW_TASK, conversationId: "conv_other", conversationKey: "ws:conv_other" }
// A wait nobody answers must fail by name instead of holding the run.
const BOUNDED = { timeout: 5_000 }
type Context = typeof NEW_TASK
type Payload = { id: string; body: string; conversationId: string }
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise<void>(resolve => setImmediate(resolve)) }

/** The queue's network: rows per conversation, the key answered before the sequence, as the native queue does. */
function queueNetwork() {
  const rows: Array<{ conversationId: string; body: string }> = []
  const queues = new Map<string, { sequence: number; rows: Array<{ payload: Payload }>; keys: Set<string> }>()
  const state = { loseNextAnswer: false }
  const queueOf = (id: string) => queues.get(id) ?? queues.set(id, { sequence: 0, rows: [], keys: new Set() }).get(id)!
  const fetchImpl = (async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target, "https://queue.invalid")
    const body = init?.body ? JSON.parse(String(init.body)) as { conversationId: string; expectedSequence: number; idempotencyKey: string; payload: Payload } : null
    const conversationId = body?.conversationId ?? url.searchParams.get("conversationId")!
    const queue = queueOf(conversationId)
    const snapshot = () => ({ workspaceId: "ws", conversationId, queueGeneration: "pqg_1", sequence: queue.sequence,
      rows: queue.rows.map((row, i) => ({ ...row, rowId: "pqr_" + i, revision: 1, snapshotSha256: "a".repeat(64),
        actor: "user", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", idempotencyKey: "key_" + i })),
      claims: [], steering: [] }) as unknown as QueueAuthoritySnapshot
    if (!body) return Response.json({ ok: true, snapshot: snapshot() })
    if (!queue.keys.has(body.idempotencyKey)) {
      if (body.expectedSequence !== queue.sequence) return Response.json({ ok: false, reason: "queue_sequence_stale", snapshot: snapshot() }, { status: 409 })
      queue.keys.add(body.idempotencyKey)
      queue.sequence += 1
      queue.rows.push({ payload: body.payload })
      rows.push({ conversationId, body: body.payload.body })
    }
    if (state.loseNextAnswer) { state.loseNextAnswer = false; throw new TypeError("network: the answer was lost") }
    return Response.json({ ok: true, snapshot: snapshot() })
  }) as typeof fetch
  return { rows, state, fetchImpl }
}

function studio(t: import("node:test").TestContext) {
  const host = globalThis as { codevalancheDesktop?: unknown }
  const previous = host.codevalancheDesktop
  host.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  t.after(() => { host.codevalancheDesktop = previous })

  const queue = queueNetwork()
  const chats = new Map<string, StudioState>()
  const chatOf = (key: string): StudioChatState => {
    if (!chats.has(key)) chats.set(key, { chat: createInitialStudioChatState({ attachmentBatchId: `batch_${key}` }) } as StudioState)
    return chats.get(key)!.chat
  }
  const dispatch = (key: string, action: StudioAction) => { chatOf(key); chats.set(key, reduceStudioChat(chats.get(key)!, action)) }
  const created: string[] = [], started: Array<{ conversationKey: string; body: string }> = [], toasts: string[] = []
  const storedDrafts: Array<{ conversationId: string; body?: string }> = []
  let finishCreation!: (created: boolean) => void
  const screenRef = { current: NEW_TASK.conversationKey }
  const shared: Partial<AgentChatSubmitAdmissionPorts> = {
    activeConversationKeyRef: screenRef,
    dispatchChatActionForConversation: dispatch,
    getConversationChatState: chatOf,
    materializeDraftConversationForSubmit: draft => new Promise(resolve => {
      created.push(draft.body)
      finishCreation = ok => resolve(ok ? { draft: { ...draft, conversationId: CREATED.conversationId }, runContext: CREATED } : null)
    }),
    restoreSubmittedDraftToComposer: (draft, context) => { dispatch(context.conversationKey, { type: "chat/setPrompt", prompt: draft.body }) },
    runCodevalancheDesktopAgentProtocolDraft: (draft, context) => {
      started.push({ conversationKey: context.conversationKey, body: draft.body })
      return new Promise<void>(() => undefined)
    },
  }
  // The one deadline of a wait runs only when the test says so.
  const deadlines = new Map<number, { run: () => void; ms: number }>()
  let nextDeadline = 0
  const committedFollowUpDoorsRef: AgentChatFollowUpPorts["committedFollowUpDoorsRef"] = { current: createAgentChatCommittedFollowUpDoors({
    setTimeoutImpl: (run, ms) => { deadlines.set(nextDeadline += 1, { run, ms }); return nextDeadline },
    clearTimeoutImpl: handle => { deadlines.delete(handle as number) },
  }) }
  let enqueued = 0
  const followUp = (context: Context): Partial<AgentChatFollowUpPorts> => ({
    getConversationChatState: chatOf, committedFollowUpDoorsRef,
    // The visible box of the screen this render belongs to.
    chatInputRef: { get current() { return { value: chatOf(context.conversationKey).agentPrompt } as HTMLTextAreaElement } } as AgentChatFollowUpPorts["chatInputRef"],
    patchStoredComposerDraft: ((conversationId: string, patch: { body?: string }) => { storedDrafts.push({ conversationId, body: patch.body }) }) as AgentChatFollowUpPorts["patchStoredComposerDraft"],
    setStudioFeedbackToast: toast => { if (toast) toasts.push(String((toast as { message: unknown }).message)) },
    handleQueueAgentPrompt: async (_fast, prompt, _at, observe) => {
      const draft = observe?.reuseDraft ?? { ...first.draft, id: `follow_up_${enqueued += 1}`, conversationId: context.conversationId, body: prompt! }
      observe?.onAttempted?.(draft)
      const answer = await enqueueAgentChatQueuedPromptDurably({ workspaceId: "ws", conversationId: context.conversationId, draft, fetchImpl: queue.fetchImpl })
      if (answer.status === "unknown") throw new Error("queue_outcome_unknown")
      return answer.status === "admitted"
    },
  })
  const first = createAgentChatSubmitFixture({ context: NEW_TASK, ports: shared, followUp: followUp(NEW_TASK) })
  const commit = (context: Context, ready = true) => {
    screenRef.current = context.conversationKey
    // Each screen is its own render of the container over the same ledgers.
    const render = context === NEW_TASK ? first : createAgentChatSubmitFixture({ context,
      ports: { ...shared, materializingDraftsRef: first.ports.materializingDraftsRef, isSubmittingRef: first.ports.isSubmittingRef,
        latestModelAuthorityIdentityRef: first.ports.latestModelAuthorityIdentityRef },
      followUp: followUp(context) })
    committedFollowUpDoorsRef.current.commit(context.conversationKey, ready ? render.followUpActions.queueFollowUpPrompt : null)
    first.ports.materializingDraftsRef.current.observeCommittedConversation(context.conversationKey)
  }
  commit(NEW_TASK)
  return {
    queue, created, started, deadlines, toasts, storedDrafts, commit, fixture: first,
    box: (context: Context) => chatOf(context.conversationKey).agentPrompt,
    type: (words: string) => dispatch(NEW_TASK.conversationKey, { type: "chat/setPrompt", prompt: words }),
    sendFirst: () => first.actions.submitDraftAfterPermission({
      draft: { ...first.draft, id: "first_message", conversationId: NEW_TASK.conversationId, body: "Build the page" },
      submittedModelId: first.draft.modelId, submittedModel: null, isPermissionPolicyCurrent: () => true,
    }),
    send: () => first.entryActions.handleRunAgentLoop({ preventDefault() {} } as Parameters<typeof first.entryActions.handleRunAgentLoop>[0]),
    creationSucceeds: () => finishCreation(true),
    creationFails: () => finishCreation(false),
  }
}

test("two messages typed while the conversation is created become its queued rows, in order, and nothing else starts", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("then add a footer")
  const footer = s.send()
  assert.equal(s.box(NEW_TASK), "", "a sent message leaves the box at once")
  s.type("and a header")
  const header = s.send()
  await settle()
  assert.deepEqual(s.queue.rows, [], "there is no conversation to queue in yet")
  s.creationSucceeds()
  assert.equal(await first, true)
  await settle()
  assert.deepEqual(s.queue.rows, [], "created is not shown: the words wait for that conversation's own screen")
  s.commit(CREATED, false)
  await settle()
  assert.deepEqual(s.queue.rows, [], "nor for a screen whose chat state is still the previous one's")
  s.commit(CREATED)
  assert.deepEqual(await Promise.all([footer, header]), ["accepted", "accepted"])
  assert.deepEqual(s.queue.rows, [
    { conversationId: CREATED.conversationId, body: "then add a footer" },
    { conversationId: CREATED.conversationId, body: "and a header" },
  ])
  assert.deepEqual(s.created, ["Build the page"], "a follow-up never creates a second conversation")
  assert.deepEqual(s.started, [{ conversationKey: CREATED.conversationKey, body: "Build the page" }], "nor starts a second run")
  assert.deepEqual([s.box(NEW_TASK), s.box(CREATED)], ["", ""])
})

test("a message sent after creation, while New task is still on screen, still belongs to the created conversation", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.creationSucceeds()
  assert.equal(await first, true)
  s.type("use blue")
  const followUp = s.send()
  await settle()
  assert.deepEqual([s.created.length, s.started.length], [1, 1])
  s.commit(CREATED)
  assert.equal(await followUp, "accepted")
  assert.deepEqual(s.queue.rows, [{ conversationId: CREATED.conversationId, body: "use blue" }])
})

test("when the conversation is never created, the first message is back in New task's box, the second stands beside it, and the person is told", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("then add a footer")
  const followUp = s.send()
  s.creationFails()
  assert.equal(await first, false)
  assert.equal(await followUp, "refused")
  assert.equal(s.box(NEW_TASK), "Build the page", "the box holds one message, never two joined")
  const beside = readAgentChatLostFollowUps(NEW_TASK.workspaceId, NEW_TASK.conversationId)
  t.after(() => { for (const item of beside) discardAgentChatLostFollowUp(item.id) })
  assert.deepEqual(beside.map(item => item.words), ["then add a footer"], "the second message keeps its words in its own bubble")
  assert.deepEqual([s.queue.rows, s.started], [[], []])
  assert.equal(s.toasts.length, 1)
})

test("a person who moved to another conversation keeps the words with the one they were sent to", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("then add a footer")
  const followUp = s.send()
  s.creationSucceeds()
  assert.equal(await first, true)
  s.commit(OTHER)
  assert.equal(await followUp, "refused")
  assert.equal(s.box(OTHER), "", "never the conversation they moved to")
  assert.equal(s.box(CREATED), "then add a footer")
  assert.deepEqual(s.storedDrafts, [{ conversationId: CREATED.conversationId, body: "then add a footer" }])
  assert.deepEqual(s.queue.rows, [])
  assert.equal(s.toasts.length, 1)
})

test("a conversation the Studio never shows gives the words back at the deadline, never silently", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("then add a footer")
  const followUp = s.send()
  s.creationSucceeds()
  assert.equal(await first, true)
  await settle()
  assert.deepEqual([...s.deadlines.values()].map(deadline => deadline.ms), [15_000], "one deadline, no polling")
  for (const deadline of [...s.deadlines.values()]) deadline.run()
  assert.equal(await followUp, "refused")
  assert.equal(s.box(CREATED), "then add a footer")
  assert.equal(s.toasts.length, 1)
  assert.equal(s.deadlines.size, 0)
})

test("another account signed in meanwhile never receives the words", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("private words")
  const followUp = s.send()
  s.creationSucceeds()
  assert.equal(await first, true)
  s.fixture.ports.latestModelAuthorityIdentityRef.current = "tenant:someone-else:ws"
  s.commit(CREATED)
  assert.equal(await followUp, "refused")
  assert.deepEqual(s.queue.rows, [])
  assert.deepEqual([s.box(NEW_TASK), s.box(CREATED), s.storedDrafts], ["", "", []])
})

test("the queue took the follow-up but its answer was lost: one row, reported as queued", BOUNDED, async t => {
  const s = studio(t)
  const first = s.sendFirst()
  await settle()
  s.type("then add a footer")
  const followUp = s.send()
  s.creationSucceeds()
  await first
  s.queue.state.loseNextAnswer = true
  s.commit(CREATED)
  assert.equal(await followUp, "accepted")
  assert.deepEqual(s.queue.rows, [{ conversationId: CREATED.conversationId, body: "then add a footer" }])
  assert.equal(s.box(CREATED), "", "words the queue holds are not offered again")
})
