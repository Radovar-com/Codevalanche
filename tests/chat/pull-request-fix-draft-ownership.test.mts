import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function mount(t: import("node:test").TestContext, draft: string, reportFailure: () => void = () => assert.fail("unexpected refusal")) {
  const host = createHookHost()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
  const frames = new Map<number, () => void>()
  let sequence = 0, focus = 0, stops = 0
  const events = Object.assign(new EventTarget(), {
    requestAnimationFrame(fn: () => void) { frames.set(++sequence, fn); return sequence },
    cancelAnimationFrame(key: number) { frames.delete(key) },
  })
  Object.defineProperty(globalThis, "window", { value: events, configurable: true })
  t.after(() => {
    host.dispose()
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    else Reflect.deleteProperty(globalThis, "window")
  })
  const delivery = loadWholeModule("app/studio/_components/codevalancheStudioPullRequestFixDelivery.ts", {
    "./containers/agentChatReturnedFollowUp.ts": { readAgentChatPersonStops: () => stops },
  })
  const { useAgentChatPullRequestFixEvents } = loadWholeModule("app/studio/_components/containers/useAgentChatPullRequestFixEvents.ts", {
    react: host.react,
    "./studioDurableUiStateClient.ts": { flushStudioPullRequestProposal: async () => true },
    "@/app/studio/_components/codevalancheStudioActivityGitModel": {
      CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT: "paste",
      CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT: "codevalanche:studio-watcher-fix-pull-request",
    },
    "@/app/studio/_components/codevalancheStudioPullRequestFixDelivery": delivery,
  })
  const chatInputRef = { current: { value: draft, focus: () => { focus++ }, setSelectionRange: () => {},
    form: { isConnected: true, dataset: { pullRequestFixReady: "true" } } } }
  const sent: string[] = [], patches: string[] = []
  const permission = deferred()
  const dispatch = (action: {prompt: string}) => { chatInputRef.current.value = action.prompt }
  const patchActiveComposerDraft = (patch: {body: string}) => { patches.push(patch.body) }
  const render = (conversationId: string, isCurrent = true, isDraftCurrent = true) => host.render(() => useAgentChatPullRequestFixEvents({
    input: { selectedWorkspace: { id: "ws" }, conversationId },
    chat: { agentPrompt: chatInputRef.current.value }, dispatch, patchActiveComposerDraft, chatInputRef,
    isCurrent, isDraftCurrent, modelAuthorityEpoch: "session", waitForPermission: () => permission.promise,
    submitFix: async (prompt: string) => { sent.push(prompt); return true },
    reportFailure,
  }))
  render("a")
  return {
    render, sent, patches, permission, stop: () => { stops++ },
    send(onSubmission: (state: string) => void) {
      return delivery.deliverPullRequestFixToConversation({
        workspaceId: "ws", conversationId: "a", pullRequestNumber: 8, prompt: "Fix 8", onSubmission,
      })
    },
    queue(number: number) {
      return delivery.deliverPullRequestFixToConversation({
        workspaceId: "ws", conversationId: "b", pullRequestNumber: number, prompt: "Fix " + number,
      })
    },
    edit(text: string) { chatInputRef.current.value = text; render("a") },
    beforeRender(text: string) { chatInputRef.current.value = text },
    fire(kind = "paste", proposalOnly = false) {
      const detail = { workspaceId: "ws", conversationId: "a", prompt: "Fix CI", preserveDraft: true, proposalOnly, outcome: undefined as string | undefined }
      events.dispatchEvent(new CustomEvent(kind === "watch" ? "codevalanche:studio-watcher-fix-pull-request" : kind, { detail }))
      return detail.outcome
    },
    frame() { for (const fn of frames.values()) fn(); frames.clear() },
    value: () => chatInputRef.current.value, focused: () => focus,
  }
}

for (const outcome of ["admitted", "still_checking", "unavailable", "stopped"] as const) {
  test("taking a fix event is not a submission receipt: " + outcome, async t => {
    const receipts: string[] = [], failures: string[] = []
    const x = mount(t, "private", () => failures.push("failed"))
    assert.deepEqual(x.send(accepted => receipts.push(accepted)), { delivered: true, mode: "immediate" })
    assert.deepEqual(receipts, [])
    if (outcome === "stopped") x.stop()
    x.permission.resolve(outcome === "stopped" ? "admitted" : outcome)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(receipts, [outcome === "admitted" ? "accepted" : outcome === "stopped" ? "stopped" : "failed"])
    assert.deepEqual(x.sent, outcome === "admitted" ? ["Fix 8"] : [])
    assert.equal(x.value(), "private")
    assert.equal(failures.length, outcome === "unavailable" || outcome === "still_checking" ? 1 : 0)
  })
}

for (const [draft, edit, proposal] of [["draft", "typing after paste", false], ["draft", "", false], ["", "", true]] as const) {
  test("a delayed Fix frame leaves the newer editor value alone, proposal=" + proposal + ", next=" + edit, t => {
    const p = mount(t, draft)
    p.fire("paste", proposal)
    assert.deepEqual(p.patches, [draft ? "draft\n\nFix CI" : "Fix CI"])
    p.edit(edit)
    p.frame()
    assert.equal(p.value(), edit)
    assert.equal(p.focused(), 0)
    assert.deepEqual(p.sent, [])
  })
}

test("Activity keeps the exact draft including an indented unfinished line", t => {
  const p = mount(t, "body  \n    ")
  assert.equal(p.fire(), "accepted")
  assert.deepEqual(p.patches, ["body  \n    \n\nFix CI"])
})

test("Activity waits for the editor and draft to agree before accepting a paste", t => {
  const p = mount(t, "earlier")
  p.beforeRender("just typed")
  assert.equal(p.fire(), undefined)
  assert.deepEqual(p.patches, [])
  assert.equal(p.value(), "just typed")
  p.edit("just typed")
  assert.equal(p.fire(), "accepted")
  assert.equal(p.value(), "just typed\n\nFix CI")
})

test("a draft from the previous chat cannot take a paste during navigation", t => {
  const p = mount(t, "other draft")
  p.render("a", false, false)
  assert.equal(p.fire(), undefined)
  assert.deepEqual(p.patches, [])
  p.render("a", false, true)
  assert.equal(p.fire(), "accepted", "model discovery alone must not block editing")
  assert.equal(p.value(), "other draft\n\nFix CI")
})

test("a current Activity paste still places the caret without sending the draft", t => {
  const p = mount(t, "draft")
  p.fire(); p.frame()
  assert.equal(p.value(), "draft\n\nFix CI")
  assert.equal(p.focused(), 1)
  assert.deepEqual(p.sent, [])
})

test("a pending Fix survives a loading render before the delivery frame", async t => {
  const p = mount(t, "draft")
  assert.equal(p.queue(7).mode, "queued_for_navigation")
  p.render("b")
  await Promise.resolve()
  p.render("b", false)
  p.render("b")
  await Promise.resolve()
  p.frame()
  p.permission.resolve("admitted")
  await p.permission.promise
  assert.deepEqual(p.sent, ["Fix 7"])
  assert.equal(p.value(), "draft")
})

test("the pending Fix belongs to the surviving permission wait only", async t => {
  const p = mount(t, "draft")
  p.queue(7)
  p.render("b")
  await Promise.resolve()
  p.frame()
  p.render("b", false)
  p.render("b")
  await Promise.resolve()
  p.frame()
  p.permission.resolve("admitted")
  await p.permission.promise
  assert.deepEqual(p.sent, ["Fix 7"])
  p.render("b", false)
  p.render("b")
  await Promise.resolve()
  p.frame()
  await Promise.resolve()
  assert.deepEqual(p.sent, ["Fix 7"])
})

test("a second Fix cannot replace another accepted request to the same conversation", async t => {
  const p = mount(t, "draft")
  assert.equal(p.queue(7).delivered, true)
  assert.deepEqual(p.queue(8), { delivered: false, reason: "pending" })
  p.render("b")
  await Promise.resolve()
  p.frame()
  p.permission.resolve("admitted")
  await p.permission.promise
  assert.deepEqual(p.sent, ["Fix 7"])
})

test("a stopped pending Fix cannot remove the request that follows it", async t => {
  const p = mount(t, "draft")
  p.queue(7)
  p.render("b")
  await Promise.resolve()
  p.stop()
  p.render("b", false)
  assert.equal(p.queue(8).delivered, true)
  p.render("b")
  await Promise.resolve()
  p.frame()
  p.permission.resolve("admitted")
  await p.permission.promise
  assert.deepEqual(p.sent, ["Fix 8"])
})

for (const stopped of [false, true]) {
  test("an immediate Fix interrupted by a model reload is never replayed, stopped=" + stopped, async t => {
    let failures = 0
    const p = mount(t, "draft", () => { failures++ })
    p.fire("watch")
    p.render("a", false)
    if (stopped) p.stop()
    p.render("a")
    p.permission.resolve("admitted")
    await p.permission.promise
    assert.deepEqual(p.sent, [])
    assert.equal(failures, stopped ? 0 : 1)
    assert.equal(p.value(), "draft")
  })
}

for (const action of ["continue", "stop", "navigate"]) {
  test("a watcher Fix awaiting admission isolates the person's draft on " + action, async t => {
    const p = mount(t, "draft")
    p.fire("watch")
    p.edit("new words")
    if (action === "stop") p.stop()
    if (action === "navigate") p.render("b")
    p.permission.resolve("admitted")
    await p.permission.promise
    assert.deepEqual(p.sent, action === "continue" ? ["Fix CI"] : [])
    assert.deepEqual(p.patches, [])
    assert.equal(p.value(), "new words")
  })
}
