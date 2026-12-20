import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  createStudioRunAuthorityFence,
  type StudioRunAuthorityFence,
} from "../../app/studio/_components/containers/useStudioRunController.ts"
import type { StudioConversationChatAuthorityTicket } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
// Lot E — E1 (R2 Phase 0): the container's family (the container and the modules moved out of it).
import { readAgentChatContainerFamilySources } from "../helpers/agentChatContainerSources.mts"

/**
 * THE RUN'S AUTHORITY HAS ONE OWNER (Lot 7A.1).
 *
 * `AgentChatContainer` used to mint the model-authority ticket in five separate
 * places, each spelling the same four fields by hand, and to keep the eight
 * decision functions that read it as local closures. Two of those five sites
 * guarded the capture, three did not; nothing but re-reading the file could
 * tell you which. This suite pins the extracted fence: the SAME inputs must
 * produce the same ticket, the same refusal, and the same continuation aborts,
 * and the container must no longer compute any of it itself.
 */

const WORKSPACE = "workspace-1"
const CONVERSATION_A = `${WORKSPACE}:conversation-a`
const CONVERSATION_B = `${WORKSPACE}:conversation-b`
const IDENTITY = JSON.stringify(["tenant-1", "user-1", WORKSPACE])
const OTHER_IDENTITY = JSON.stringify(["tenant-1", "user-2", WORKSPACE])

type FenceHarness = {
  fence: StudioRunAuthorityFence
  errors: unknown[]
  surface: { current: StudioConversationChatAuthorityTicket }
  setSurface: (next: Partial<StudioConversationChatAuthorityTicket>) => void
}

function createHarness(overrides: {
  activeConversationKey?: string
  boundConversationKey?: string
  modelAuthorityIdentity?: string
  modelAuthorityEpoch?: string
  boundModelAuthorityIdentity?: string
  boundModelAuthorityEpoch?: string
  latestModelAuthorityIdentity?: string
  isActiveConversationChatStateCurrent?: boolean
} = {}): FenceHarness {
  const activeConversationKey = overrides.activeConversationKey ?? CONVERSATION_A
  const modelAuthorityIdentity = overrides.modelAuthorityIdentity ?? IDENTITY
  const modelAuthorityEpoch = overrides.modelAuthorityEpoch ?? `${modelAuthorityIdentity}:0`
  const errors: unknown[] = []
  const surface = {
    current: {
      workspaceId: WORKSPACE,
      conversationKey: activeConversationKey,
      modelAuthorityIdentity,
      modelAuthorityEpoch,
    } as StudioConversationChatAuthorityTicket,
  }
  const fence = createStudioRunAuthorityFence({
    workspaceId: WORKSPACE,
    activeConversationKey,
    modelAuthorityIdentity,
    modelAuthorityEpoch,
    isActiveConversationChatStateCurrent: overrides.isActiveConversationChatStateCurrent ?? true,
    readBoundConversationKey: () => overrides.boundConversationKey ?? activeConversationKey,
    readBoundModelAuthorityIdentity: () => overrides.boundModelAuthorityIdentity ?? modelAuthorityIdentity,
    readBoundModelAuthorityEpoch: () => overrides.boundModelAuthorityEpoch ?? modelAuthorityEpoch,
    readLatestModelAuthorityIdentity: () => overrides.latestModelAuthorityIdentity ?? modelAuthorityIdentity,
    readCurrentAuthority: () => surface.current,
    continuationControllers: new Map<AbortController, () => boolean>(),
    setError: (message) => { errors.push(message) },
  })
  return {
    fence,
    errors,
    surface,
    setSurface: (next) => { surface.current = { ...surface.current, ...next } },
  }
}

test("one capture, the same four fields: the ticket is minted from the fence's own surface", () => {
  const harness = createHarness()
  const ticket = harness.fence.captureModelAuthorityTicket()
  assert.deepEqual(ticket, {
    workspaceId: WORKSPACE,
    conversationKey: CONVERSATION_A,
    modelAuthorityIdentity: IDENTITY,
    modelAuthorityEpoch: `${IDENTITY}:0`,
  })
  // A capture is a copy, never the live surface: retargeting a draft ticket
  // must not rewrite what "current" means.
  assert.notEqual(ticket, harness.surface.current)
})

test("the same refusal message and no ticket when the account or model settings moved", () => {
  const stale = createHarness({ latestModelAuthorityIdentity: OTHER_IDENTITY })
  assert.equal(stale.fence.hasCurrentModelAuthority(), false)
  assert.equal(stale.fence.rejectStaleModelAuthorityAction(), true)
  assert.equal(stale.fence.captureCurrentModelAuthorityTicket(), null)
  assert.equal(stale.errors.length, 2)
  // The refusal is the SAME shipped copy the container raised, still semantic
  // until render: a refactor may not turn a translated key into raw English.
  assert.deepEqual(stale.errors[0], {
    key: "studio.core.yourAccountOrModelSettingsChangedWaitForTheCurrentModelListBeforeSubmitting",
  })
  assert.deepEqual(stale.errors[0], stale.errors[1])

  const fresh = createHarness()
  assert.equal(fresh.fence.hasCurrentModelAuthority(), true)
  assert.equal(fresh.fence.rejectStaleModelAuthorityAction(), false)
  assert.notEqual(fresh.fence.captureCurrentModelAuthorityTicket(), null)
  assert.deepEqual(fresh.errors, [])
})

test("a render boundary that is not current refuses the imperative action", () => {
  const harness = createHarness({ isActiveConversationChatStateCurrent: false })
  assert.equal(harness.fence.hasCurrentModelAuthority(), false)
  const boundElsewhere = createHarness({ boundConversationKey: CONVERSATION_B })
  assert.equal(boundElsewhere.fence.hasCurrentModelAuthority(), false)
  const boundOtherEpoch = createHarness({ boundModelAuthorityEpoch: `${IDENTITY}:1` })
  assert.equal(boundOtherEpoch.fence.hasCurrentModelAuthority(), false)
})

test("a ticket stops being current when the conversation or the epoch moves, and a run keeps its own conversation", () => {
  const harness = createHarness()
  const ticket = harness.fence.captureModelAuthorityTicket()
  assert.equal(harness.fence.isModelAuthorityTicketCurrent(ticket), true)
  assert.equal(harness.fence.isRunModelAuthorityCurrent(ticket, { conversationKey: CONVERSATION_A }), true)
  assert.equal(harness.fence.isRunModelAuthorityCurrent(ticket, { conversationKey: CONVERSATION_B }), false)

  harness.setSurface({ conversationKey: CONVERSATION_B })
  assert.equal(harness.fence.isModelAuthorityTicketCurrent(ticket), false)
  // A dispatched run outlives the rendered conversation: the continuation
  // fence still recognises it while the workspace, identity and epoch hold.
  assert.equal(harness.fence.isRunModelAuthorityCurrent(ticket, { conversationKey: CONVERSATION_A }), true)

  harness.setSurface({ conversationKey: CONVERSATION_A, modelAuthorityEpoch: `${IDENTITY}:1` })
  assert.equal(harness.fence.isModelAuthorityTicketCurrent(ticket), false)
  assert.equal(harness.fence.isRunModelAuthorityCurrent(ticket, { conversationKey: CONVERSATION_A }), false)

  const retired = harness.fence.captureModelAuthorityTicket()
  retired.draftMaterializationAuthorityState = "retired"
  assert.equal(harness.fence.isModelAuthorityTicketCurrent(retired), false)
})

test("a start under a stale ticket does not run, and a start under a current ticket returns its value", () => {
  const harness = createHarness()
  const ticket = harness.fence.captureModelAuthorityTicket()
  const current = harness.fence.runWithCurrentModelAuthority(ticket, () => "started")
  assert.deepEqual(current, { started: true, value: "started" })

  harness.setSurface({ modelAuthorityEpoch: `${IDENTITY}:9` })
  let ran = false
  const stale = harness.fence.runWithCurrentModelAuthority(ticket, () => { ran = true; return "started" })
  assert.equal(ran, false)
  assert.deepEqual(stale, { started: false, value: undefined })
})

test("a continuation is refused under a stale ticket and aborted when the surface moves under it", () => {
  const harness = createHarness()
  const ticket = harness.fence.captureModelAuthorityTicket()
  const continuation = harness.fence.beginModelAuthorityContinuation(ticket)
  assert.ok(continuation)
  assert.equal(continuation.controller.signal.aborted, false)

  // Still current: the sweep leaves it alone.
  harness.fence.abortStaleModelAuthorityContinuations()
  assert.equal(continuation.controller.signal.aborted, false)

  harness.setSurface({ modelAuthorityEpoch: `${IDENTITY}:2` })
  harness.fence.abortStaleModelAuthorityContinuations()
  assert.equal(continuation.controller.signal.aborted, true)

  // A second sweep is a no-op, and a new continuation under the stale ticket
  // is refused rather than created and immediately abandoned.
  harness.fence.abortStaleModelAuthorityContinuations()
  assert.equal(harness.fence.beginModelAuthorityContinuation(ticket), null)
})

test("finishing a continuation removes it, so a later surface change cannot abort a settled request", () => {
  const harness = createHarness()
  const ticket = harness.fence.captureModelAuthorityTicket()
  const continuation = harness.fence.beginModelAuthorityContinuation(ticket)
  assert.ok(continuation)
  continuation.finish()
  harness.setSurface({ modelAuthorityEpoch: `${IDENTITY}:3` })
  harness.fence.abortStaleModelAuthorityContinuations()
  assert.equal(continuation.controller.signal.aborted, false)
})

const REPO_ROOT = path.join(import.meta.dirname, "../..")

test("the container no longer mints authority tickets or restates the fence's decisions", () => {
  // Lot E — E1 (R2 Phase 0): the container and every module moved out of it.
  for (const { file, source: container } of readAgentChatContainerFamilySources()) {
    assert.equal(
      container.includes("captureStudioConversationChatAuthorityTicket"),
      false,
      `${file} must take its ticket from the run controller's fence, not mint five of its own`,
    )
    for (const restated of [
      "function hasCurrentModelAuthority(",
      "function rejectStaleModelAuthorityAction(",
      "function captureCurrentModelAuthorityTicket(",
      "function isModelAuthorityTicketCurrent(",
      "function isRunModelAuthorityCurrent(",
      "function runWithCurrentModelAuthority(",
      "function abortStaleModelAuthorityContinuations(",
      "function beginModelAuthorityContinuation(",
    ]) {
      assert.equal(
        container.includes(restated),
        false,
        `${file} must not define ${restated.slice("function ".length)} itself; the fence owns it`,
      )
    }
  }
})

test("exactly one module outside the primitives mints the authority ticket", () => {
  const containersDir = path.join(REPO_ROOT, "app/studio/_components/containers")
  const owners: string[] = []
  for (const entry of fs.readdirSync(containersDir)) {
    if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue
    if (entry === "useStudioConversationChatStates.ts") continue
    const source = fs.readFileSync(path.join(containersDir, entry), "utf8")
    if (source.includes("captureStudioConversationChatAuthorityTicket(")) owners.push(entry)
  }
  assert.deepEqual(
    owners,
    ["useStudioRunController.ts"],
    "the run's authority has one owner: the run controller that also answers ownership",
  )
})
