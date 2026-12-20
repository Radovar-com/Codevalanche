// SOL-24n 0019 (campaign 1.1.74.18, D18 rounds 7/8/15/16): a double-click on Send, or Enter
// followed by a click, on a conversation that already has turns. The first gesture started the
// run; the second rebuilt the same send (same admission key) while that run held the
// conversation. RETIRED: it showed "This conversation is already running" and put the words
// that were already sent back in the box, one press away from sending them twice.
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
const { createAgentChatSubmitAdmissionActions } = await import("../../app/studio/_components/containers/agentChatSubmitAdmissionActions.ts")

test("the second gesture of one send changes nothing; another message is still refused with its words back", async () => {
  const previousDesktop = (globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop
  ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  const errors: unknown[] = [], restored: string[] = [], started: string[] = []
  const fixture = createAgentChatSubmitFixture({ ports: {
    input: { ...createAgentChatSubmitFixture().ports.input, setError: error => { if (error) errors.push(error) } },
    createRunPresentationScope: () => ({ setError: error => { if (error) errors.push(error) }, setToast: () => undefined }),
    restoreSubmittedDraftToComposer: draft => { restored.push(draft.id) },
    runCodevalancheDesktopAgentProtocolDraft: (draft, context, options) => {
      started.push(draft.id)
      fixture.ports.activeStudioRunRegistry.register(context, { kind: options.activeRunKind ?? "exclusive", controller: new AbortController() })
      return new Promise<void>(() => undefined)
    },
  } })
  try {
    const { ports, draft, actions } = fixture
    const send = (d: typeof draft) => actions.runMaterializedChatDraft({
      draft: d, runContext: ports.getActiveRunContext(), submittedModelId: d.modelId, submittedModel: null,
      modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
    })
    assert.equal(send(draft), true, "the first gesture starts the run")
    assert.equal(send({ ...draft }), false, "the second gesture of the same send starts nothing")
    assert.deepEqual(started, [draft.id])
    assert.deepEqual(errors, [], "no refusal is shown for the send that is running")
    assert.deepEqual(restored, [], "the words already sent do not come back to the box")
    assert.equal(send({ ...draft, id: "another_draft", body: "Another prompt" }), false)
    assert.equal(errors.length, 1, "a different message while the run works is still refused")
    assert.deepEqual(restored, ["another_draft"], "and its words are given back")
  } finally {
    ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = previousDesktop
  }
})

test("a busy conversation returns a separate send's draft even when its words and timing match", async () => {
  const previousDesktop = (globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop
  ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  const errors: unknown[] = [], restored: string[] = [], started: string[] = []
  const fixture = createAgentChatSubmitFixture({ ports: {
    createRunPresentationScope: () => ({ setError: error => { if (error) errors.push(error) }, setToast: () => undefined }),
    restoreSubmittedDraftToComposer: draft => { restored.push(draft.id) },
    runCodevalancheDesktopAgentProtocolDraft: (draft, context, options) => {
      started.push(draft.id)
      fixture.ports.activeStudioRunRegistry.register(context, { kind: options.activeRunKind ?? "exclusive", controller: new AbortController() })
      return new Promise<void>(() => undefined)
    },
  } })
  try {
    const { ports, draft, actions } = fixture
    const send = (d: typeof draft) => actions.runMaterializedChatDraft({
      draft: d, runContext: ports.getActiveRunContext(), submittedModelId: d.modelId, submittedModel: null,
      modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
    })
    const at = (ms: number) => new Date(Date.parse(draft.createdAt) + ms).toISOString()
    assert.equal(send(draft), true)
    assert.equal(send({ ...draft, createdAt: at(40) }), false, "the second click reuses the key and starts nothing")
    assert.deepEqual([started, errors, restored], [[draft.id], [], []], "nothing is shown or put back")
    assert.equal(send({ ...draft, id: "typed_again_now", createdAt: at(40) }), false)
    assert.equal(send({ ...draft, id: "typed_again", createdAt: at(20_000) }), false)
    assert.deepEqual(restored, ["typed_again_now", "typed_again"], "both distinct drafts are put back")
    assert.equal(errors.length, 2)
  } finally {
    ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = previousDesktop
  }
})

// SOL-24n 0027 (rebuilt 1.1.75, D18 rounds 7/15/16): the container builds these actions on every
// render, so a redraw between the two gestures handed the second one a fresh memory.
test("a redraw between the two gestures does not make the second one a refused send", async () => {
  const previousDesktop = (globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop
  ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  const errors: unknown[] = [], restored: string[] = [], started: string[] = []
  const fixture = createAgentChatSubmitFixture({ ports: {
    createRunPresentationScope: () => ({ setError: error => { if (error) errors.push(error) }, setToast: () => undefined }),
    restoreSubmittedDraftToComposer: draft => { restored.push(draft.id) },
    runCodevalancheDesktopAgentProtocolDraft: (draft, context, options) => {
      started.push(draft.id)
      fixture.ports.activeStudioRunRegistry.register(context, { kind: options.activeRunKind ?? "exclusive", controller: new AbortController() })
      return new Promise<void>(() => undefined)
    },
  } })
  try {
    const { ports, draft } = fixture
    // Each gesture reaches a freshly built set of actions, as after a render of the container.
    const send = (d: typeof draft) => createAgentChatSubmitAdmissionActions(ports).runMaterializedChatDraft({
      draft: d, runContext: ports.getActiveRunContext(), submittedModelId: d.modelId, submittedModel: null,
      modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
    })
    const at = (ms: number) => new Date(Date.parse(draft.createdAt) + ms).toISOString()
    assert.equal(send(draft), true)
    assert.equal(send({ ...draft }), false, "Enter then a click: the same key after a redraw starts nothing")
    assert.equal(send({ ...draft, createdAt: at(40) }), false, "a double-click after a redraw reuses the key")
    assert.deepEqual([started, errors, restored], [[draft.id], [], []], "no refusal shown, no words back in the box")
    assert.equal(send({ ...draft, id: "another", body: "Another prompt", createdAt: at(60) }), false)
    assert.deepEqual(restored, ["another"], "a different message is still refused with its words back")
    // Another container (another window of the app) keeps its own memory.
    const other = createAgentChatSubmitFixture()
    assert.notEqual(other.ports.materializingDraftsRef, ports.materializingDraftsRef)
  } finally {
    ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = previousDesktop
  }
})

// SOL-24n 0030 (candidate A, D18 rounds 7/8/15): the run registers only once its lifecycle module has
// loaded, so the second gesture arrived while nothing held the conversation yet.
test("a second gesture before the first run has registered starts nothing; the same words later start again", async () => {
  const previousDesktop = (globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop
  ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  const errors: unknown[] = [], restored: string[] = [], started: string[] = []
  const fixture = createAgentChatSubmitFixture({ ports: {
    createRunPresentationScope: () => ({ setError: error => { if (error) errors.push(error) }, setToast: () => undefined }),
    restoreSubmittedDraftToComposer: draft => { restored.push(draft.id) },
    // As in the app: the run is not registered yet when the second gesture arrives.
    runCodevalancheDesktopAgentProtocolDraft: (draft) => { started.push(draft.id); return new Promise<void>(() => undefined) },
  } })
  try {
    const { ports, draft } = fixture
    const send = (d: typeof draft) => createAgentChatSubmitAdmissionActions(ports).runMaterializedChatDraft({
      draft: d, runContext: ports.getActiveRunContext(), submittedModelId: d.modelId, submittedModel: null,
      modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
    })
    const at = (ms: number) => new Date(Date.parse(draft.createdAt) + ms).toISOString()
    assert.equal(send(draft), true)
    now += 80
    assert.equal(send({ ...draft }), false, "Enter then a click: the same send is not started again")
    assert.equal(send({ ...draft, createdAt: at(40) }), false, "the second click of a double-click still reuses the key")
    assert.deepEqual([started, errors, restored], [[draft.id], [], []], "one start, no refusal, no words back")
    now += 5_000
    assert.equal(send({ ...draft, id: "typed_again", createdAt: at(5_000) }), true, "the same words sent again later are a new message")
    assert.deepEqual(started, [draft.id, "typed_again"])
  } finally {
    Date.now = realNow
    ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = previousDesktop
  }
})
