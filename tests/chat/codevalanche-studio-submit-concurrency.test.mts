import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test, { type TestContext } from "node:test"
import {
  admitCodevalancheStudioBootBackgroundReads,
  holdCodevalancheStudioBootBackgroundReads,
  runCodevalancheStudioBackgroundRead,
} from "../../lib/ui/codevalancheStudioBackgroundReads.ts"
import { createAgentChatSubmitFixture, type AgentChatSubmitAdmissionPorts } from "../_helpers/agentChatSubmitFixture.mts"

function submitHarness(t: TestContext, grantPermission = false) {
  const desktop = globalThis as { codevalancheDesktop?: unknown }
  const previousDesktop = desktop.codevalancheDesktop
  desktop.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  t.after(() => { desktop.codevalancheDesktop = previousDesktop })
  const isSubmittingRef: AgentChatSubmitAdmissionPorts["isSubmittingRef"] = { current: new Map() }
  const permission = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } } as const
  const starts: string[] = []
  const releases: Array<() => void> = []
  const sent: Array<{ id: string; body: string }> = []
  const restored: string[] = []
  const presentations: unknown[] = []
  let policyReady = true
  const start = (conversationId: string, id: string, bypassSubmitLock = false) => {
    const context = { workspaceId: "workspace", conversationId, conversationKey: `workspace:${conversationId}`, selectedPath: null, projectContext: null }
    const { actions, draft } = createAgentChatSubmitFixture({ context, ports: {
      isSubmittingRef,
      setSubmissionPresentation: value => { presentations.push(value) },
      finalizeNativePermissionForSubmit: () => {
        starts.push(id)
        const reply = Promise.withResolvers<typeof permission | null>()
        releases.push(() => reply.resolve(grantPermission ? permission : null))
        return reply.promise
      },
      restoreSubmittedDraftToComposer: current => { restored.push(current.body) },
      runCodevalancheDesktopAgentProtocolDraft: async current => { sent.push({ id: current.id, body: current.body }) },
    } })
    return actions.submitDraftAfterPermission({
      isPermissionPolicyCurrent: () => policyReady,
      draft: { ...draft, id, body: "typed during boot" },
      submittedModelId: draft.modelId,
      submittedModel: null,
      bypassSubmitLock,
    })
  }
  return { start, starts, releases, sent, restored, presentations, isSubmittingRef, setPolicyReady: (ready: boolean) => { policyReady = ready } }
}

test("a pending submission in A does not block B from starting", async t => {
  const harness = submitHarness(t)
  const a = harness.start("A","request-A")
  const b = harness.start("B","request-B")
  assert.deepEqual(harness.starts, ["request-A","request-B"])
  harness.releases.forEach(release => release())
  assert.deepEqual(await Promise.all([a, b]), [false, false])
  assert.equal(harness.isSubmittingRef.current.size, 0)
})

test("text typed during boot dispatches once after permission readiness, never behind the boot's optional reads", async t => {
  // The app's module barrier, held exactly as the Studio chrome holds it on a boot.
  holdCodevalancheStudioBootBackgroundReads()
  const optional = Promise.withResolvers<void>()
  let optionalStarted = false
  let optionalSettled = false
  const background = runCodevalancheStudioBackgroundRead(async () => {
    optionalStarted = true; await optional.promise; optionalSettled = true
  })
  try {
    const harness = submitHarness(t, true)
    harness.setPolicyReady(false)
    assert.equal(await harness.start("A", "typed-once"), false)
    assert.deepEqual(harness.starts, [], "permission checks still precede any protected action")
    assert.deepEqual(harness.presentations, [], "a refused submit never takes the draft out of the composer")
    assert.deepEqual(harness.restored, [], "nothing was taken, so nothing has to be put back")
    harness.setPolicyReady(true)
    // The barrier is still closed: the submit path must go out without waiting on it.
    const accepted = harness.start("A", "typed-once")
    const duplicate = harness.start("A", "typed-once")
    assert.deepEqual(harness.starts, ["typed-once"])
    harness.releases[0]()
    assert.equal(await accepted, true)
    assert.equal(await duplicate, false)
    assert.equal(harness.sent.length, 1)
    assert.equal(harness.sent[0]!.body, "typed during boot")
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(optionalStarted, false, "the prompt was sent while the boot still held the optional reads")
  } finally {
    // The composer's admission releases them; the prompt never waited for their answer.
    admitCodevalancheStudioBootBackgroundReads()
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(optionalStarted, true)
  assert.equal(optionalSettled, false)
  optional.resolve()
  await background
  assert.equal(optionalSettled, true)
})

test("the submit owner never routes a prompt through the boot's background-read barrier", async () => {
  const source = await fs.readFile("app/studio/_components/containers/agentChatSubmitAdmissionActions.ts", "utf8")
  assert.equal(source.includes("codevalancheStudioBackgroundReads"), false,
    "a typed prompt is the read the barrier exists to make room for; it must never wait behind it")
})

test("an older submission cannot release a newer owner's lock for the same conversation", async t => {
  const harness = submitHarness(t)
  const first = harness.start("A","first")
  const duplicate = harness.start("A","duplicate")
  assert.deepEqual(harness.starts,["first"],"double send of the same conversation remains blocked")
  const replacement = harness.start("A","replacement",true)
  harness.releases[0]()
  await first
  const third = harness.start("A","third")
  assert.deepEqual(harness.starts,["first","replacement"],"finishing first must not unlock replacement")
  harness.releases.forEach(release => release())
  await Promise.all([duplicate,replacement,third])
})

test("queue handovers preserve a waiting admission and hand the following messages over in order", async t => {
  const desktop = globalThis as { codevalancheDesktop?: unknown }
  const previousDesktop = desktop.codevalancheDesktop
  desktop.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  t.after(() => { desktop.codevalancheDesktop = previousDesktop })

  const permission = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } as const
  const confirmPermission = Promise.withResolvers<typeof permission>()
  const firstQueueReceipt = Promise.withResolvers<boolean>()
  const secondQueueReceipt = Promise.withResolvers<boolean>()
  const secondQueueStarted = Promise.withResolvers<void>()
  const queueRequests: (string | undefined)[] = []
  const sent: string[] = []
  let permissionChecks = 0
  t.after(() => {
    confirmPermission.resolve(permission)
    firstQueueReceipt.resolve(true)
    secondQueueReceipt.resolve(true)
  })

  const { actions, draft, followUpActions, ports } = createAgentChatSubmitFixture({
    ports: {
      finalizeNativePermissionForSubmit: () => {
        permissionChecks += 1
        return confirmPermission.promise
      },
      runCodevalancheDesktopAgentProtocolDraft: async current => { sent.push(current.id) },
    },
    followUp: {
      handleQueueAgentPrompt: async (_fastMode, message) => {
        queueRequests.push(message)
        if (queueRequests.length === 1) return firstQueueReceipt.promise
        secondQueueStarted.resolve()
        return secondQueueReceipt.promise
      },
    },
  })
  const send = (id: string) => actions.submitDraftAfterPermission({
    isPermissionPolicyCurrent: () => true,
    draft: { ...draft, id, body: id },
    submittedModelId: draft.modelId,
    submittedModel: null,
  })
  const first = send("original")
  assert.equal(permissionChecks, 1)

  const queuedFirst = followUpActions.queueFollowUpPrompt("run_live", "first follow-up", null, undefined)
  const queuedSecond = followUpActions.queueFollowUpPrompt("run_live", "second follow-up", null, undefined)
  assert.deepEqual(queueRequests, ["first follow-up"])
  firstQueueReceipt.resolve(true)
  await secondQueueStarted.promise
  assert.deepEqual(queueRequests, ["first follow-up", "second follow-up"])
  assert.equal(await queuedFirst, "accepted")
  secondQueueReceipt.resolve(true)
  assert.equal(await queuedSecond, "accepted")

  const premature = send("premature successor")
  assert.equal(permissionChecks, 1, "an older admission still owns its send slot after both handovers release")
  assert.equal(await premature, false)
  assert.deepEqual(sent, [])

  confirmPermission.resolve(permission)
  assert.equal(await first, true)
  assert.equal(await send("next deliberate send"), true)
  assert.deepEqual(sent, ["original", "next deliberate send"])
  assert.equal(ports.isSubmittingRef.current.size, 0)
})
