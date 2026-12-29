/**
 * A message typed while a run is live: steer or queue, end to end on the
 * client side, with a fake harness (lane steering-queue, 2026-09-05).
 *
 * The state model this file pins:
 *
 *   STEER  composer -> POST /steer -> harness live input (Claude stdin
 *          stream-json, Codex app-server turn/steer) -> "Steering" under the
 *          user's own bubble -> "Picked up" when the model's next output
 *          follows the write. One identity per message; a retry never
 *          delivers twice; a refused steer (run not live) falls back to the
 *          queue; an indeterminate one keeps the message in the composer.
 *
 *   QUEUE  composer -> durable server queue -> the list under the composer
 *          shows Queued -> Sending (claimed) -> Sent (run bound) -> gone
 *          (run ended). A head that refuses to start three times is Failed
 *          with a Retry, and stays listed. Rows another session holds are
 *          listed too: a row must never vanish and come back on its own.
 *
 * The drain-loop regression (2026-09-04) is here as well, against the
 * coordinator's new exhaustion signal: 40 polls, 3 attempts, one Failed mark.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import ts from "typescript"

import {
  classifyCodevalancheComposerSteerDelivery,
  resolveCodevalancheComposerFollowUpBehaviorForMessage,
  resolveCodevalancheComposerSteerAttempt,
} from "../../lib/ai/codevalancheComposerFollowUpContract.ts"
import {
  listCodevalancheHarnessesWithNativeSteering,
  resolveCodevalancheComposerFollowUpCapabilityForHarness,
} from "../../lib/ai/codevalancheHarnessRegistry.ts"
import {
  buildCodevalancheStudioComposerFollowUpNotice,
  describeCodevalancheStudioComposerQueuedFollowUp,
  resolveCodevalancheStudioComposerQueuedFollowUpNotice,
  describeCodevalancheStudioComposerFollowUpNotQueuedNotice,
  CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE,
  CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE,
} from "../../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts"
import {
  planAgentChatFollowUpAfterSteer,
  planAgentChatFollowUpSubmit,
} from "../../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"
import {
  buildAgentChatSteerRecheckKey,
  forgetAgentChatSteerRecheck,
  scheduleAgentChatSteerRecheck,
} from "../../app/studio/_components/containers/agentChatSteerAutoRecheck.ts"
import { keepAgentChatLostFollowUp, readAgentChatLostFollowUps } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import * as steerFiles from "../../app/studio/_components/containers/agentChatSteerFiles.ts"
import {
  buildAgentChatFailedAttachmentsRefusal,
  buildAgentChatSubmitDraftPlan,
} from "../../app/studio/_components/containers/agentChatSubmitDraftPlan.ts"
import { selectAgentChatFollowUpAttachments } from "../../app/studio/_components/containers/agentChatFollowUpAttachments.ts"
import {
  countAgentChatPendingQueuedPrompts,
  countAgentChatRunnableQueuedPrompts,
  markAgentChatFailedQueuedPrompts,
  projectQueueSnapshotToRunPrompts,
  resolveAgentChatQueueHold,
  resolveAgentChatQueuePauseReason,
  selectAgentChatQueuedPromptHead,
  type QueueAuthoritySnapshot,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { createAgentChatFailedSendRetryMarkers } from "../../app/studio/_components/containers/agentChatFailedSendRetryMarker.ts"
import { forgetAgentChatMessageInBox, readAgentChatMessageInBox } from "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { readAgentChatPersonStops, returnAgentChatFollowUp, standAgentChatFollowUpApart } from "../../app/studio/_components/containers/agentChatReturnedFollowUp.ts"
import { isLeavingComposerSend } from "../../app/studio/_components/containers/agentChatLeavingComposerCarry.ts"
import { createAgentChatQueueHydrationDrainCoordinator } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"
import type { StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"
import { buildCodevalancheStudioSteerMessageId } from "../../app/studio/_components/containers/codevalancheStudioSteerSegments.ts"
import { openPageTurn, pageTurnData } from "../../lib/desktop/codevalancheOpenPage.ts"
import { buildGithubTaskSubmission } from "../../app/studio/_components/githubTaskSubmission.ts"

function draft(id: string, body: string): StudioChatPromptDraft {
  return {
    id,
    conversationId: "default",
    body,
    createdAt: "2026-09-05T00:00:00.000Z",
    workspaceRevision: "rev-1",
    attachments: [],
    modelId: "claude-fable-5",
    reasoningEffort: "medium",
    mode: "chat",
  }
}

function row(id: string, body: string, revision = 1) {
  return {
    rowId: `pqr_${id}`,
    revision,
    snapshotSha256: `sha_${id}`,
    actor: "test-user",
    createdAt: "2026-09-05T00:00:00.000Z",
    updatedAt: "2026-09-05T00:00:00.000Z",
    idempotencyKey: `enqueue:${id}`,
    payload: draft(id, body),
  }
}

function snapshot(input: {
  claims?: QueueAuthoritySnapshot["claims"]
  rows?: QueueAuthoritySnapshot["rows"]
  sequence?: number
}): QueueAuthoritySnapshot {
  return {
    workspaceId: "ws",
    conversationId: "default",
    queueGeneration: "pqg_1",
    sequence: input.sequence ?? 1,
    rows: input.rows ?? [],
    claims: input.claims ?? [],
    migration: null,
    capabilities: { liveInterjection: false },
  }
}

// ── which harness steers ────────────────────────────────────────────────────

test("Claude Code and Codex both declare native steering with a live-input adapter; a queue preference still queues", () => {
  const ids = listCodevalancheHarnessesWithNativeSteering().map((descriptor) => descriptor.id)
  assert.ok(ids.includes("claude-code"), `claude-code must steer natively, got ${JSON.stringify(ids)}`)
  assert.ok(ids.some((id) => id.includes("codex")), `a Codex harness must steer natively, got ${JSON.stringify(ids)}`)
  for (const id of ids) {
    const steer = resolveCodevalancheComposerFollowUpCapabilityForHarness(id, "steer")
    assert.deepEqual(steer, { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null })
    const queue = resolveCodevalancheComposerFollowUpCapabilityForHarness(id, "queue")
    assert.equal(queue.effectiveBehavior, "queue")
    assert.equal(queue.unsupportedReason, null, "a queue the user chose earns no degradation sentence")
  }
  const unknown = resolveCodevalancheComposerFollowUpCapabilityForHarness("no-such-harness", "steer")
  assert.equal(unknown.effectiveBehavior, "queue")
  assert.match(unknown.unsupportedReason ?? "", /queued/u)
})

// ── steer, with a fake harness ──────────────────────────────────────────────

test("a retried steer reuses its identity, and the composer maps each delivery answer", () => {
  // Delivery to the harness's live input is native (Rust); the client owns
  // the identity it sends and what it does with each answer.
  const first = resolveCodevalancheComposerSteerAttempt({
    pending: null,
    runId: "run-steer-lifecycle",
    message: "also add a README",
    buildMessageId: () => "cq_steer_1",
  })
  // The same words against the same run on a retry keep the SAME identity,
  // so the harness ledger can refuse the second delivery.
  const retry = resolveCodevalancheComposerSteerAttempt({
    pending: first,
    runId: "run-steer-lifecycle",
    message: "also add a README",
    buildMessageId: () => "cq_steer_2",
  })
  assert.equal(retry.messageId, "cq_steer_1")
  assert.equal(retry.message, first.message)

  // What the composer does with each answer: delivered -> shown under the
  // user's message; a 409 run_not_live -> the queue; a 503 -> keep it.
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: true, status: 200 }), "delivered")
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error: "steer_run_not_live" }), "refused")
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 409, error: "steer_turn_rejected" }), "refused")
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 503, error: "steer_delivery_indeterminate" }), "indeterminate")
  assert.equal(classifyCodevalancheComposerSteerDelivery({ responseOk: false, status: 500 }), "indeterminate")
})

test("a steered message has no line while it waits, then Read by the agent once the agent read it (owner, 3 Nov 2026)", () => {
  const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness("claude-code", "steer")
  const steering = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability,
    steers: [{ conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "cq_steer_1", state: "steering", sameTurn: null }],
  })
  assert.equal(steering?.tone, "steer")
  assert.equal(steering?.text, null, "a steer the user chose gets no sentence over the composer")
  assert.deepEqual(steering?.sent.map((entry) => entry.messageId), ["cq_steer_1"])
  // RETIRED HERE: "Steering -- delivered, waiting for the agent to read it", and
  // (owner, 3 Nov 2026, 1.1.12) "It will read this at the next step": once sent it
  // is sent, so a waiting steer keeps no line at all (pinned in
  // codevalanche-studio-mid-run-messages.test.mts). Only "Read by the agent" remains.
  assert.equal(steering?.sent[0]?.text, "")

  const pickedUp = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability,
    steers: [{ conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "cq_steer_1", state: "picked_up", sameTurn: true }],
  })
  // Owner mockup, 24 Oct 2026: a read message keeps one quiet line, "Read by
  // the agent", and its bubble is at full strength. RETIRED HERE: the line
  // simply went away (live app, 9 Oct 2026, #7).
  assert.deepEqual(pickedUp?.sent.map((entry) => entry.text), ["Read by the agent"])
  assert.equal(pickedUp?.text, null, "still nothing over the composer")

  assert.equal(buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: false, capability, steers: [] }), null)
  assert.equal(buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: true, capability, steers: [] }), null)
})

// ── queue projection: Queued, Sending, Sent, never vanished ─────────────────

test("a claimed head stays listed as Sending, a started one as Sent, and the head to send is the first row still waiting", () => {
  const sendingClaim = {
    ...row("a", "first"),
    delivery: { state: "claimed" as const, claimId: "c1", claimantId: "tab-other", startedAt: null, serverRunId: null, serverRunKind: null },
  }
  const projectedSending = projectQueueSnapshotToRunPrompts(snapshot({
    claims: [sendingClaim],
    rows: [row("b", "second"), row("c", "third")],
  }))
  assert.deepEqual(
    projectedSending.map((prompt) => [prompt.id, prompt.queueDelivery?.state]),
    [["a", "sending"], ["b", "queued"], ["c", "queued"]],
  )
  assert.equal(selectAgentChatQueuedPromptHead(projectedSending)?.id, "b", "a row another session holds is never the head to claim")
  assert.equal(countAgentChatPendingQueuedPrompts(projectedSending), 2)

  const sentClaim = {
    ...sendingClaim,
    delivery: { ...sendingClaim.delivery, startedAt: "2026-09-05T00:00:01.000Z", serverRunId: "run_9", serverRunKind: "desktop_agent" as const },
  }
  const projectedSent = projectQueueSnapshotToRunPrompts(snapshot({ claims: [sentClaim], rows: [row("b", "second")] }))
  assert.deepEqual(projectedSent[0]?.queueDelivery, { state: "sent", serverRunId: "run_9" })
  assert.equal(projectedSent[0]?.queueRowId, "pqr_a")

  // An empty queue projects to nothing; a legacy draft with no state is pending.
  assert.deepEqual(projectQueueSnapshotToRunPrompts(snapshot({})), [])
  assert.equal(selectAgentChatQueuedPromptHead([draft("legacy", "no state")])?.id, "legacy")
})

test("a failed mark lands only on rows still waiting, and the count under the composer ignores rows already sent", () => {
  const prompts = projectQueueSnapshotToRunPrompts(snapshot({
    claims: [{ ...row("s", "sent one"), delivery: { state: "claimed", claimId: "c", claimantId: "me", startedAt: "2026-09-05T00:00:01.000Z", serverRunId: "run_1", serverRunKind: "desktop_agent" } }],
    rows: [row("a", "first"), row("b", "second")],
  }))
  const marked = markAgentChatFailedQueuedPrompts(prompts, new Set(["a", "s"]))
  assert.deepEqual(
    marked.map((prompt) => [prompt.id, prompt.queueDelivery?.state]),
    [["s", "sent"], ["a", "failed"], ["b", "queued"]],
  )
  assert.equal(countAgentChatPendingQueuedPrompts(marked), 2, "a failed row still waits; a sent row does not")
  assert.equal(markAgentChatFailedQueuedPrompts(prompts, new Set()).length, prompts.length)
})

// ── the drain loop of 2026-09-04, now with the Failed signal ────────────────

test("a head that refuses to start is attempted three times over forty polls, marked Failed once, and Retry hands it a full budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let sequence = 1
  let attempts = 0
  const published: string[][] = []
  const coordinator = createAgentChatQueueHydrationDrainCoordinator({
    retryDelayMs: 0,
    maxAttempts: 3,
    onExhaustedHeadsChanged: (keys) => published.push([...keys].sort()),
  })
  const runNextQueuedPrompt = async () => {
    attempts += 1
    // The send path refused: the claim was taken and released, which bumps
    // the authority's sequence exactly as the real server does.
    sequence += 2
    return false
  }
  const admit = (headRowKey = "ws:default:cq_stuck") => coordinator.admit({
    snapshotKey: `ws:default:pqg_loop:${sequence}`,
    headRowKey,
    pendingRowCount: 1,
    claimedRowCount: 0,
    runActive: false,
    runNextQueuedPrompt,
  })
  for (let poll = 0; poll < 40; poll += 1) {
    await admit()
    t.mock.timers.tick(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(attempts, 3, `the refused head was attempted ${attempts} times; the budget is 3`)
  assert.deepEqual(published, [["ws:default:cq_stuck"]], "Failed is published once, when the budget is spent")
  assert.equal(coordinator.isHeadExhausted("ws:default:cq_stuck"), true)

  // Retry: the budget is forgotten (published as empty), and the next poll
  // -- a new snapshot key from the refresh -- attempts again, up to 3 more.
  coordinator.forgetHead("ws:default:cq_stuck")
  assert.deepEqual(published.at(-1), [])
  assert.equal(coordinator.isHeadExhausted("ws:default:cq_stuck"), false)
  sequence += 1
  for (let poll = 0; poll < 10; poll += 1) {
    await admit()
    t.mock.timers.tick(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(attempts, 6, "after Retry the head gets a whole new budget, not one attempt")
  assert.deepEqual(published.at(-1), ["ws:default:cq_stuck"])

  // A different head is new work: the spent mark clears and it is attempted.
  const before = attempts
  await admit("ws:default:cq_other")
  assert.equal(attempts, before + 1)
  assert.deepEqual(published.at(-1), [], "a new head clears the previous head's Failed mark")
  coordinator.dispose()
})

// ── the post-claim bounce loop of 2026-09-11 (Garden Demo) ─────────

test("a terminal post-claim refusal exhausts once and is never resurrected by the claim/release head flip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let attempts = 0
  const published: string[][] = []
  const coordinator = createAgentChatQueueHydrationDrainCoordinator({
    retryDelayMs: 0,
    maxAttempts: 3,
    onExhaustedHeadsChanged: (keys) => published.push([...keys].sort()),
  })
  const headA = "ws:default:cq_blocked"
  const noneHead = "ws:default:none"
  let sequence = 1
  // The send refuses non-transiently (blocked route). Claiming and releasing
  // the row bumps the authority sequence exactly as the real server does.
  const runNextQueuedPrompt = async () => { attempts += 1; sequence += 2; return "terminal" as const }
  await coordinator.admit({
    snapshotKey: `ws:default:pqg:${sequence}`,
    headRowKey: headA,
    pendingRowCount: 1,
    claimedRowCount: 0,
    runActive: false,
    runNextQueuedPrompt,
  })
  assert.equal(attempts, 1, "attempted exactly once, not three times")
  assert.equal(coordinator.isHeadExhausted(headA), true)
  assert.deepEqual(published.at(-1), [headA], "Failed is published once")

  // The claim/release flips the observed head to `none` (claimed frame) and
  // back to headA (released frame) over the next polls. A terminal head must
  // NOT be handed a fresh budget by that flip and re-claimed every lease.
  for (let poll = 0; poll < 20; poll += 1) {
    await coordinator.admit({
      snapshotKey: `ws:default:pqg:${sequence}`,
      headRowKey: noneHead,
      pendingRowCount: 0,
      claimedRowCount: 1,
      runActive: false,
      runNextQueuedPrompt,
    })
    sequence += 1
    await coordinator.admit({
      snapshotKey: `ws:default:pqg:${sequence}`,
      headRowKey: headA,
      pendingRowCount: 1,
      claimedRowCount: 0,
      runActive: false,
      runNextQueuedPrompt,
    })
    sequence += 1
    t.mock.timers.tick(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(attempts, 1, `the terminal head must never be re-claimed; attempts=${attempts}`)
  assert.equal(coordinator.isHeadExhausted(headA), true, "the Failed mark survives the claim/release flip")

  // Retry forgets the terminal mark so the user can send it again after fixing it.
  coordinator.forgetHead(headA)
  assert.equal(coordinator.isHeadExhausted(headA), false)
  coordinator.dispose()
})

test("the coordinator does not drain while a run is live or while any row is claimed", async () => {
  let attempts = 0
  const coordinator = createAgentChatQueueHydrationDrainCoordinator({ retryDelayMs: 0 })
  const base = {
    headRowKey: "ws:default:cq_a",
    pendingRowCount: 1,
    runNextQueuedPrompt: async () => { attempts += 1; return true },
  }
  await coordinator.admit({ ...base, snapshotKey: "k1", claimedRowCount: 0, runActive: true })
  await coordinator.admit({ ...base, snapshotKey: "k2", claimedRowCount: 1, runActive: false })
  assert.equal(attempts, 0, "a live run or a held row means the queue waits")
  await coordinator.admit({ ...base, snapshotKey: "k3", claimedRowCount: 0, runActive: false })
  assert.equal(attempts, 1)
  await coordinator.admit({ ...base, snapshotKey: "k3", claimedRowCount: 0, runActive: false })
  assert.equal(attempts, 1, "the same snapshot is never drained twice")
  coordinator.dispose()
})

// ── H99: where a message goes when the run has not published an id yet ──────
//
// DEFECT (installed 0.2.7778, owner profile). With "Default follow-up
// behavior" = Steer, a message sent one to four seconds after a run started —
// while the screen still said "Starting desktop agent" and neither this tab's
// run registry nor the desktop projection had a run id — VANISHED. The message
// box emptied, and the message was in no transcript, no durable queue row, no
// draft and no journal; the sidecar saw no request to any steer or queue route
// in that window.
//
// The mechanism was a silent fall-through. `handleRunAgentLoop` asked for a run
// id, got none, and dropped out of the steering branch without deciding
// anything; the generic submit plan then decided on its own, knowing only
// `chat.isRunningAgent`, and nothing in the path ever said what had become of
// the message. This block drives the REAL `handleRunAgentLoop` out of the
// container — its own source, transpiled, with every collaborator handed in —
// so "where did my message go" is asserted on the shipped function rather than
// on a paraphrase of it.

const H99_REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const H99_CONTAINER_PATH = path.join(
  H99_REPO_ROOT, "app", "studio", "_components", "containers", "useAgentChatDelivery.ts",
)
const h99ContainerAst = ts.createSourceFile(
  "useAgentChatDelivery.ts",
  readFileSync(H99_CONTAINER_PATH, "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)
const h99SubmitEntryAst = ts.createSourceFile(
  "agentChatSubmitEntryActions.ts",
  readFileSync(path.join(H99_REPO_ROOT, "app/studio/_components/containers/agentChatSubmitEntryActions.ts"), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TS,
)
const h99FollowUpAst = ts.createSourceFile(
  "agentChatFollowUpQueueActions.ts",
  readFileSync(path.join(H99_REPO_ROOT, "app/studio/_components/containers/agentChatFollowUpQueueActions.ts"), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TS,
)
// The submit path as the container declares it: the entry point, plus the two
// helpers it hands a queued message to. Whichever exist are compiled into one
// scope, so the real functions call each other exactly as they ship.
const h99SubmitFunctions = new Map<string, string>()
const findSubmit = (node: ts.Node, tree: ts.SourceFile) => {
  if (ts.isFunctionDeclaration(node) && node.name && [
    "handleRunAgentLoop", "forgetPendingSteerAttempt", "queueFollowUpPrompt", "returnToPerson", "readMessageInBox", "readUnconfirmedDraftInBox", "boxStillHolds", "giveWordsBack", "letGoOfFiles",
    // B1/B2: the steer's hand-over hold and its box/entry helpers.
    "holdSteerHandOver", "readSteerBox", "leaveBoxForSteer", "keepUnconfirmedSteerVisible", "retryUnconfirmedSteer",
    // The box holds the person's words; a sent message may carry a Figma block after them.
    "boxHolds",
    // Owner mockup (24 Oct 2026): an unconfirmed steer is announced, its bubble says "Checking…".
    "announceUnconfirmedSteer",
    "settleSteerFiles", "readSendAttachments", "canRedirectThisMessage",
    "hasQueuedAgentChatFollowUp", "reserveAgentChatFollowUpHandover",
    "holdAgentChatSubmissionHandover", "openSubmissionSlot", "releaseSubmissionSlotIfIdle",
  ].includes(node.name.text)) {
    h99SubmitFunctions.set(node.name.text, node.getText(tree).replace(/^export /, ""))
  } else if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      const name = declaration.name.getText(tree)
      if (["followUpHandoverStates", "startingRunWaits"].includes(name)) h99SubmitFunctions.set(name, node.getText(tree))
    }
  }
  ts.forEachChild(node, (child) => findSubmit(child, tree))
}
findSubmit(h99ContainerAst, h99ContainerAst)
findSubmit(h99SubmitEntryAst, h99SubmitEntryAst)
findSubmit(h99FollowUpAst, h99FollowUpAst)
const admissionFile = "app/studio/_components/containers/agentChatSubmitAdmissionActions.ts"
const admissionAst = ts.createSourceFile(admissionFile, readFileSync(path.join(H99_REPO_ROOT, admissionFile), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
findSubmit(admissionAst, admissionAst)
assert.ok(h99SubmitFunctions.get("handleRunAgentLoop"), "AgentChatContainer must still declare handleRunAgentLoop")
const h99SubmitCompiled = ts.transpileModule([...h99SubmitFunctions.values()].join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

const H99_MODEL = {
  id: "openai:gpt-5.4",
  label: "GPT-5.4",
  provider: "openai",
  tier: "advanced",
  providerStatus: "ready",
  reasoningEfforts: ["low", "medium", "high"],
  defaultReasoningEffort: "medium",
  modelChoice: {
    driverId: "openai",
    modelId: "gpt-5.4",
    connectionId: "conn_openai_1",
    harnessId: "codex",
  },
}

type H99Options = {
  isRunning: boolean
  runId?: string | null
  followUpBehavior?: "steer" | "queue"
  steerDelivery?: "delivered" | "refused" | "indeterminate"
  /** False models a durable queue that will not take the row (stale scope, transport gone). */
  queueAdmits?: boolean
  queuedPrompts?: StudioChatPromptDraft[]
  message?: string
  /**
   * The list as the authority returns it after the enqueue — what the real
   * `applySnapshot` writes into `queuedPromptsRef`. Absent: the list is unchanged.
   */
  afterEnqueue?: (prompts: StudioChatPromptDraft[], message: string) => StudioChatPromptDraft[]
  /** The failed attempt whose words are back in the box (round 4); absent: an ordinary draft. */
  retryOf?: string
  /** The list as the authority returns it after Retry on a row; absent: unchanged. */
  afterRetry?: (prompts: StudioChatPromptDraft[]) => StudioChatPromptDraft[]
  /** False models a Retry the authority refused. */
  retryAdmits?: boolean
  /**
   * The queue's answer per send, in order (round 5): "admitted", "refused"
   * (a known no), or "unknown" (the answer was lost and could not be
   * reconciled — the queue client throws). Absent: from `queueAdmits`.
   */
  queueOutcomes?: Array<"admitted" | "refused" | "unknown">
  /** The steer answer per send, in order (round 5). Absent: `steerDelivery`. */
  steerDeliveries?: Array<"delivered" | "refused" | "indeterminate">
  /** The composer's chips (live register 9 Oct 2026, #6). Absent: none. */
  pendingChatAttachments?: unknown[]
}

function createH99SubmitHarness(options: H99Options) {
  const message = options.message ?? "second message"
  const probe = {
    steer: [] as { runId: string; message: string }[],
    queued: [] as string[],
    ran: [] as string[],
    toasts: [] as string[],
    errors: [] as string[],
    /** Anything that would un-pause or reorder the queue. A send must issue none. */
    queueCommands: [] as string[],
    /** Every draft handed to the queue door, and the draft each send asked it to REUSE (round 5). */
    attemptedDrafts: [] as Array<{ id: string; body: string }>,
    reusedDrafts: [] as Array<{ id: string; body: string } | null>,
    /** Every steer attempt with its identity, and whether it was a resend of an unconfirmed one. */
    steerAttempts: [] as Array<{ runId: string; message: string; messageId: string; resend: boolean }>,
  }
  let queueCalls = 0
  let steerCalls = 0
  let currentRunId: string | null = options.runId ?? null
  // The visible message box. Everything that clears or restores it goes through
  // here, so "did the message survive" is one readable value.
  let composerBody = message
  const setComposerBody = (next: string) => { composerBody = next }
  const queuedPrompts = options.queuedPrompts ?? []
  const queuedPromptsRef = { current: queuedPrompts }
  const failedSendRetryMarkers = createAgentChatFailedSendRetryMarkers()
  if (options.retryOf) failedSendRetryMarkers.attach("ws:conv", options.retryOf)
  const chat = {
    agentPrompt: message,
    isRunningAgent: options.isRunning,
    selectedChatModelId: H99_MODEL.id,
    chatModelOptions: [H99_MODEL],
    pendingChatAttachments: options.pendingChatAttachments ?? [] as unknown[],
    attachmentBatchId: "batch_h99",
    composerReferences: [] as unknown[],
    queuedPrompts,
  }
  let draftSequence = 0
  const deps: Record<string, unknown> = {
    hasCurrentCodevalancheStudioNativePermission: () => true,
    selectedHarnessId: "claude-code",
    nativePermission: null,
    permissionDiscovery: { isPolicyCurrent: () => true },
    captureCurrentModelAuthorityTicket: () => ({ conversationKey: "ws:conv" }),
    isModelAuthorityTicketCurrent: () => true,
    isSubmittingRef: { current: new Map<string, unknown>() },
    // No New task is being turned into a conversation in these cases (round 6).
    materializingDraftsRef: { current: { get: () => null } },
    activeConversationKey: "ws:conv",
    activeConversationKeyRef: { current: "ws:conv" },
    chatInputRef: { current: { get value() { return composerBody } } },
    chat,
    agentChatRunActivity: {
      isRunning: options.isRunning,
      source: options.isRunning ? "in_flight_request" : "idle",
    },
    dispatch: (action: { type: string; prompt?: string }) => {
      if (action.type === "chat/setPrompt") setComposerBody(action.prompt ?? "")
    },
    dispatchChatActionForConversation: (_key: string, action: { type: string; prompt?: string }) => {
      if (action.type === "chat/setPrompt") setComposerBody(action.prompt ?? "")
    },
    getConversationChatState: () => ({ ...chat, agentPrompt: composerBody, queuedPrompts: queuedPromptsRef.current }),
    patchActiveComposerDraft: () => undefined,
    patchStoredComposerDraft: () => undefined,
    primeSubmittedTurnAutoFollow: () => undefined,
    // Component state the submit path reads since Q60/Q61 (lane MB).
    cancelSubmittedTurnAutoFollow: () => undefined,
    queueHandOverTokensRef: { current: new Set<symbol>() },
    queueHandOverChainRef: { current: new Map<string, Promise<void>>() },
    isEditingQueuedPrompt: () => false,
    readAgentChatPersonStops,
    isLeavingComposerSend,
    returnAgentChatFollowUp, standAgentChatFollowUpApart,
    forgetAgentChatMessageInBox, keepAgentChatLostFollowUp, readAgentChatMessageInBox,
    // No annotation chips on the composer in these cases (the annotated-turn
    // path is its own lane and its own tests).
    annotationChips: { chips: [] },
    activeStudioRunRegistry: { getServerRunId: () => currentRunId },
    desktopAgentProjection: null,
    resolveCodevalancheComposerFollowUpBehaviorForMessage,
    resolveCodevalancheComposerSteerAttempt,
    pendingSteerAttemptRef: { current: new Map<string, unknown>() },
    buildStudioChatPromptDraftId: () => `h99_draft_${draftSequence += 1}`,
    followUpCapability: {
      steerSupported: true,
      effectiveBehavior: options.followUpBehavior ?? "steer",
      unsupportedReason: null,
    },
    steerRunningAgent: async (
      attempt: { runId: string; message: string; messageId: string },
      steerOptions?: { resend?: boolean },
    ) => {
      probe.steer.push({ runId: attempt.runId, message: attempt.message })
      probe.steerAttempts.push({ ...attempt, resend: steerOptions?.resend === true })
      const planned = options.steerDeliveries?.[steerCalls]
      steerCalls += 1
      return planned ?? options.steerDelivery ?? "delivered"
    },
    resolveChatModelSelectionForSubmit: () => ({
      chat,
      selectedChatModel: H99_MODEL,
      selectedModelChoice: H99_MODEL.modelChoice,
      selectedChatModelIntelligence: "medium",
    }),
    buildAgentChatSubmitDraftPlan,
    countAgentChatPendingQueuedPrompts,
    countAgentChatRunnableQueuedPrompts,
    // No presentation port: the box is driven through `dispatch` (B2).
    steerPresentation: undefined,
    readQueuedPrompts: () => queuedPromptsRef.current,
    unconfirmedFollowUpsRef: { current: new Map<string, unknown>() },
    CODEVALANCHE_STUDIO_COMPOSER_FOLLOW_UP_UNCONFIRMED_NOTICE,
    CODEVALANCHE_STUDIO_COMPOSER_STEER_UNCONFIRMED_NOTICE,
    planAgentChatFollowUpSubmit,
    planAgentChatFollowUpAfterSteer,
    // Files ride a steer only where the live harness takes them; Stop with words sends them now.
    steerFiles,
    // A message the queue would not take stays as the person's bubble (owner mockup, point 5).
    keepAgentChatLostFollowUp,
    // The automatic re-check of an unconfirmed steer (no bubble here: never scheduled).
    buildAgentChatSteerRecheckKey,
    forgetAgentChatSteerRecheck,
    scheduleAgentChatSteerRecheck,
    // The submit entry asks whether the message carries files of its own (7 Oct 2026).
    selectAgentChatFollowUpAttachments,
    // A file that could not be uploaded holds the message (live register 9 Oct 2026, #6).
    buildAgentChatFailedAttachmentsRefusal,
    describeCodevalancheStudioComposerQueuedFollowUp,
    resolveCodevalancheStudioComposerQueuedFollowUpNotice,
    resolveAgentChatQueueHold,
    resolveAgentChatQueuePauseReason,
    failedSendRetryMarkersRef: { current: failedSendRetryMarkers },
    queueAuthority: {
      resume: async () => { probe.queueCommands.push("resume"); return true },
      retryByPromptId: async (promptId: string) => {
        probe.queueCommands.push(`retry:${promptId}`)
        if (options.retryAdmits === false) return false
        if (options.afterRetry) queuedPromptsRef.current = options.afterRetry(queuedPromptsRef.current)
        return true
      },
      promoteByPromptId: async (promptId: string) => { probe.queueCommands.push(`promote:${promptId}`); return true },
    },
    describeCodevalancheStudioComposerFollowUpNotQueuedNotice,
    getActiveComposerDraftWorkspaceRevision: () => "rev_h99",
    composerDraftRef: { current: null },
    activeSkillSelection: null,
    readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
    resolveCodevalancheComposerFastModeSubmissionForModel: () => null,
    setStudioFeedbackToast: (toast: { kind: string; message: string }) => {
      probe.toasts.push(toast.message)
    },
    input: {
      conversationId: "conv_h99",
      selectedWorkspace: { id: "ws", rootDir: "C:/ws" },
      setError: (value: string | null) => { if (value) probe.errors.push(value) },
    },
    // The message box is cleared as the row is handed over — by the admitted
    // row's own clear, and in the reported defect by the starting run's
    // conversation moving out from under it. Whether the queue then takes the
    // row is the variable here; the clearing is not.
    handleQueueAgentPrompt: async (
      _fast: unknown, prompt: string, _capturedAt?: string,
      observe?: {
        onAdmitted?: (draftId: string) => void
        onAttempted?: (draft: { id: string; body: string }) => void
        reuseDraft?: { id: string; body: string }
      },
    ) => {
      setComposerBody("")
      const planned = options.queueOutcomes?.[queueCalls]
      queueCalls += 1
      const draft = observe?.reuseDraft ?? { id: `cq_attempt_${queueCalls}`, body: prompt }
      probe.reusedDrafts.push(observe?.reuseDraft ?? null)
      probe.attemptedDrafts.push(draft)
      observe?.onAttempted?.(draft)
      if (planned === "unknown") throw new Error("queue_outcome_unknown")
      if (planned === "refused" || (!planned && options.queueAdmits === false)) return false
      probe.queued.push(prompt)
      if (options.afterEnqueue) queuedPromptsRef.current = options.afterEnqueue(queuedPromptsRef.current, prompt)
      observe?.onAdmitted?.("cq_new")
      return true
    },
    submitDraftAfterPermission: async (submission: { draft: { body: string } }) => {
      probe.ran.push(submission.draft.body)
      setComposerBody("")
      return true
    },
    buildCodevalancheStudioSteerMessageId,
    openPageTurn,
    pageTurnData,
    buildGithubTaskSubmission,
    // An accepted send lifts the Figma chip's × in the same function (P03 S3); no chip here.
    resetCodevalancheStudioFigmaContextDismissal: () => undefined,
  }
  const submit = new Function(
    "deps",
    `const ports = deps;const {${Object.keys(deps).join(",")}} = deps;${h99SubmitCompiled};return handleRunAgentLoop.bind(null, null)`, // imperative submit, already prepared
  )(deps) as (event: { preventDefault(): void }, fast: unknown) => Promise<string>
  return {
    probe,
    failedSendRetryMarkers,
    composerBody: () => composerBody,
    said: () => [...probe.toasts, ...probe.errors].join(" | "),
    submit: () => submit({ preventDefault() {} }, null),
    /** The person types into the box. */
    type: (text: string) => { setComposerBody(text); chat.agentPrompt = text },
    /** The run the conversation holds changes (round 5: it ends between two sends). */
    setRunning: (isRunning: boolean, runId: string | null = null) => {
      const activity = deps.agentChatRunActivity as { isRunning: boolean; source: string }
      activity.isRunning = isRunning
      activity.source = isRunning ? "in_flight_request" : "idle"
      chat.isRunningAgent = isRunning
      currentRunId = runId
    },
  }
}

test("H99: a message sent while the run is still starting is queued, and the composer says so", async () => {
  const harness = createH99SubmitHarness({ isRunning: true, runId: null, followUpBehavior: "steer" })
  const outcome = await harness.submit()
  assert.deepEqual(harness.probe.steer, [], "there is no published run to steer at yet")
  assert.deepEqual(harness.probe.ran, [], "a live run is never joined by a second direct run")
  assert.deepEqual(
    harness.probe.queued,
    ["second message"],
    "the message must reach the durable queue, not fall through in silence",
  )
  assert.equal(outcome, "accepted")
  const said = harness.said()
  assert.match(said, /queued/iu, `the user must be told it was queued; said: ${said}`)
  assert.match(said, /starting/iu, `the user must be told the agent was still starting; said: ${said}`)
})

test("H99: a message the durable queue will not take stays as the person's bubble with Send again, never silently gone", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: null, followUpBehavior: "steer", queueAdmits: false,
  })
  const outcome = await harness.submit()
  assert.equal(outcome, "refused")
  assert.deepEqual(harness.probe.ran, [])
  // Owner mockup, 24 Oct 2026, point 5. RETIRED HERE: the words back in the
  // box with "not sent -- they are back in the message box".
  assert.equal(readAgentChatLostFollowUps("ws", "conv").at(-1)?.words, "second message",
    "a message the queue refused must still be visible, not silently gone")
  assert.doesNotMatch(harness.said(), /message box/iu, `no toast about the box; said: ${harness.said()}`)
})

test("H99: a steer the harness refuses lands in the durable queue and is never dropped", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDelivery: "refused",
  })
  const outcome = await harness.submit()
  assert.equal(harness.probe.steer.length, 1, "the live run is offered the message first")
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.deepEqual(harness.probe.ran, [])
  assert.equal(outcome, "accepted")
  assert.match(harness.said(), /queued/iu, `said: ${harness.said()}`)
})

test("H99: a steer with an unknown outcome keeps the message visible and never sends it twice", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDelivery: "indeterminate",
  })
  const outcome = await harness.submit()
  assert.equal(outcome, "refused")
  assert.deepEqual(harness.probe.queued, [], "an unknown delivery must not be queued as well")
  assert.deepEqual(harness.probe.ran, [])
  assert.equal(harness.composerBody(), "second message")
})

test("H99: a new message joins the queue behind messages already waiting", async () => {
  const harness = createH99SubmitHarness({
    isRunning: false,
    runId: null,
    queuedPrompts: [draft("cq_a", "first"), draft("cq_b", "then this")],
  })
  const outcome = await harness.submit()
  assert.deepEqual(
    harness.probe.ran,
    [],
    "a direct run would execute the newest message ahead of every message already waiting",
  )
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.equal(outcome, "accepted")
  assert.match(harness.said(), /earlier messages go first/iu, `said: ${harness.said()}`)
})

test("H99: with nothing waiting and no run going, send still starts the run directly", async () => {
  const harness = createH99SubmitHarness({ isRunning: false })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.queued, [])
  assert.deepEqual(harness.probe.ran, ["second message"])
})

test("H99: a live run the harness can steer is unchanged, and the message goes straight to the agent", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDelivery: "delivered",
  })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.steer, [{ runId: "run_live_1", message: "second message" }])
  assert.deepEqual(harness.probe.queued, [], "a delivered steer is not also queued")
  assert.deepEqual(harness.probe.ran, [])
})

test("live register #6: a file that could not be uploaded holds a Steer; the words do not go without it", async () => {
  const failed = {
    localId: "shot-2", id: null, batchId: "batch_h99", fileName: "image.png", mimeType: "image/png",
    sizeBytes: 4, kind: "image", previewUrl: null, status: "error", error: "Failed to upload chat attachment.",
  }
  for (const isRunning of [true, false]) {
    const harness = createH99SubmitHarness({
      isRunning, runId: isRunning ? "run_live_1" : null, followUpBehavior: "steer", steerDelivery: "delivered",
      pendingChatAttachments: [failed],
    })
    assert.equal(await harness.submit(), "refused")
    assert.deepEqual(harness.probe.steer, [], "the words are not steered while a file failed")
    assert.deepEqual(harness.probe.queued, [], "nor queued")
    assert.deepEqual(harness.probe.ran, [], "nor run")
    assert.equal(harness.composerBody(), "second message", "the words stay in the box")
    assert.deepEqual(harness.probe.errors, [
      { key: "studio.composer.submit.attachmentsFailed", values: { count: 1 } },
    ] as never, "the person is told how many files failed and what to do")
  }
})

test("H99: the follow-up destination is one decision, and every queued message carries a reason", () => {
  const base = { pendingQueuedPromptCount: 0, hasMessage: true } as const
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, isRunning: true, runId: "run_1", followUpBehavior: "steer" }),
    { kind: "steer", runId: "run_1" },
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, isRunning: true, runId: null, followUpBehavior: "steer" }),
    { kind: "queue", reason: "run_starting" },
    "no run id means queue and say so, never a guess and never a second run",
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, isRunning: true, runId: "   ", followUpBehavior: "steer" }),
    { kind: "queue", reason: "run_starting" },
    "a blank run id is no run id",
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, isRunning: true, runId: "run_1", followUpBehavior: "queue" }),
    { kind: "queue", reason: "run_live" },
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({
      ...base, isRunning: false, runId: null, followUpBehavior: "steer", pendingQueuedPromptCount: 2,
    }),
    { kind: "queue", reason: "queue_not_empty" },
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, isRunning: false, runId: null, followUpBehavior: "steer" }),
    { kind: "run" },
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({
      isRunning: false, runId: null, followUpBehavior: "steer", pendingQueuedPromptCount: 2, hasMessage: false,
    }),
    { kind: "run" },
    "a send carrying only attachments has nothing to queue",
  )
  assert.deepEqual(planAgentChatFollowUpAfterSteer("delivered"), { kind: "accepted" })
  assert.deepEqual(planAgentChatFollowUpAfterSteer("refused"), { kind: "queue", reason: "steer_refused" })
  assert.deepEqual(
    planAgentChatFollowUpAfterSteer("indeterminate"),
    { kind: "keep_visible" },
    "an unknown delivery may already be with the agent, so it is never queued as well",
  )
  assert.equal(
    describeCodevalancheStudioComposerQueuedFollowUp("run_live"),
    null,
    "the behavior the user chose needs no sentence",
  )
  assert.match(describeCodevalancheStudioComposerQueuedFollowUp("run_starting") ?? "", /still starting/u)
  assert.match(describeCodevalancheStudioComposerQueuedFollowUp("queue_not_empty") ?? "", /earlier messages/u)
  assert.match(describeCodevalancheStudioComposerQueuedFollowUp("steer_refused") ?? "", /^Queued/u)
})

// ── L2-A: the truth about a queue that will not move on its own ─────────────
//
// DEFECT (installed app, 22 Sep 2026, a regression from the H99 lot). Stop on a
// run with a follow-up queued left the queue "Paused · Retry". The person then
// typed a NEW message: it was parked behind the paused row — which is the
// owner's contract, order is kept and a send never un-pauses anything — but
// the composer said "Queued — your earlier messages go first.", and then
// nothing ran until Retry. The sentence was picked from the reason taken before
// the send, which knew only that SOME rows were waiting. These drive the
// shipped submit path; the queue list after the send is what the authority
// returns to `applySnapshot`.

function heldDraft(id: string, body: string, state: "paused" | "failed" | "queued"): StudioChatPromptDraft {
  return { ...draft(id, body), queueDelivery: { state } }
}
function joinedAs(state: "paused" | "queued") {
  return (prompts: StudioChatPromptDraft[], message: string) => [...prompts, heldDraft("cq_new", message, state)]
}

// B10 (audit, Oct 2026): RETIRED -- "a new message behind paused/failed
// messages joins behind them". After a Stop every message the person sent
// queued behind a queue that would send nothing until Retry, so nothing ran.
// A paused or failed row waits for Resume/Retry, not for the next message:
// with no run going the new message runs now, and the paused rows stay
// exactly as they were (nothing un-paused, nothing reordered).
for (const [label, state] of [["paused", "paused"], ["did not start", "failed"]] as const) {
  test(`B10: with no run, a new message behind a ${label} message runs now and leaves that row alone`, async () => {
    const harness = createH99SubmitHarness({
      isRunning: false,
      runId: null,
      followUpBehavior: state === "paused" ? "queue" : "steer",
      queuedPrompts: [heldDraft("cq_a", "the follow-up queued before Stop", state)],
    })
    assert.equal(await harness.submit(), "accepted")
    assert.equal(harness.probe.ran.length, 1, "the new message runs instead of waiting behind a paused queue")
    assert.deepEqual(harness.probe.queued, [])
    assert.deepEqual(harness.probe.queueCommands, [], "sending a message never un-pauses or reorders the queue")
  })
}

test("L2-A: a follow-up that lands in a stopped queue with nothing ahead of it says the queue is paused", async () => {
  // The list before the send is empty; only the snapshot returned for the
  // enqueue shows that the queue it joined is paused.
  const harness = createH99SubmitHarness({
    isRunning: true,
    runId: "run_live_1",
    followUpBehavior: "queue",
    queuedPrompts: [],
    afterEnqueue: joinedAs("paused"),
  })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.steer, [])
  assert.deepEqual(harness.probe.ran, [])
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.equal(harness.said(), "Your message is queued, but the queue is paused. Press Retry to send it.")
})

test("L2-A: with the Queue setting, a message sent while the run is still starting is queued in silence", async () => {
  const harness = createH99SubmitHarness({ isRunning: true, runId: null, followUpBehavior: "queue" })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.steer, [], "a Queue setting never steers")
  assert.deepEqual(harness.probe.ran, [], "a live run is never joined by a second direct run")
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.equal(
    harness.said(),
    "",
    `the person chose Queue, so the queued row is the whole story; said: ${harness.said()}`,
  )
})

test("L2-A: the starting-window reason belongs to Steer; with the Queue setting the reason is the person's own", () => {
  const base = { isRunning: true, runId: null, pendingQueuedPromptCount: 0, hasMessage: true } as const
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, followUpBehavior: "queue" }),
    { kind: "queue", reason: "run_live" },
    "with Queue the message is queued with or without a run id",
  )
  assert.deepEqual(
    planAgentChatFollowUpSubmit({ ...base, followUpBehavior: "steer" }),
    { kind: "queue", reason: "run_starting" },
    "with Steer the missing run id is why it could not go live, so it keeps its sentence",
  )
})

test("L2-A: the queued sentence is decided on the queue as the authority returned it", () => {
  const paused = heldDraft("cq_p", "held", "paused")
  const failed = heldDraft("cq_f", "did not start", "failed")
  const waiting = heldDraft("cq_q", "waiting", "queued")
  assert.equal(resolveAgentChatQueueHold({ before: [paused], after: [paused, paused] }), "paused")
  assert.equal(resolveAgentChatQueueHold({ before: [], after: [paused] }), "paused",
    "a stopped queue with nothing in it holds the new row too")
  assert.equal(resolveAgentChatQueueHold({ before: [failed], after: [waiting, waiting] }), "failed",
    "this tab's own Did-not-start mark is not in a fresh snapshot")
  assert.equal(resolveAgentChatQueueHold({ before: [paused], after: [waiting, waiting] }), null,
    "a queue resumed meanwhile holds nothing")
  assert.equal(resolveAgentChatQueueHold({ before: [waiting], after: [waiting, waiting] }), null)

  const say = resolveCodevalancheStudioComposerQueuedFollowUpNotice
  assert.equal(
    say({ reason: "queue_not_empty", hold: "paused", hasEarlierMessages: true }),
    "Your earlier messages are paused. Press Retry to send them in order.",
  )
  assert.equal(
    say({ reason: "run_live", hold: "paused", hasEarlierMessages: false }),
    "Your message is queued, but the queue is paused. Press Retry to send it.",
  )
  assert.match(say({ reason: "queue_not_empty", hold: "failed", hasEarlierMessages: true }) ?? "", /did not start.*Press Retry/u)
  assert.equal(say({ reason: "run_live", hold: null, hasEarlierMessages: true }), null,
    "the behavior the person chose needs no sentence")
  assert.match(say({ reason: "queue_not_empty", hold: null, hasEarlierMessages: true }) ?? "", /earlier messages go first/u)
  assert.match(say({ reason: "run_starting", hold: null, hasEarlierMessages: false }) ?? "", /still starting/u)
  for (const sentence of [
    say({ reason: "queue_not_empty", hold: "paused", hasEarlierMessages: true }),
    say({ reason: "run_live", hold: "paused", hasEarlierMessages: false }),
    say({ reason: "queue_not_empty", hold: "failed", hasEarlierMessages: true }),
  ]) {
    assert.doesNotMatch(sentence ?? "", /dispatch|claim|snapshot|queue_|run_/u, "plain words only")
  }
})

// ── L2-A round 4: the words put back after a failed send are a RETRY ───────
//
// A direct send failed; the Studio put the words back in the box and the
// follow-ups behind it wait, paused. Sent again, the words used to join the
// queue BEHIND their own follow-ups (the H99 rule), so "change it" ran after
// "test it". A retry keeps its place: queued, then Retry on that row — the
// authority's atomic promote-to-front-and-resume, the one resume whose old
// replay cannot undo a newer Stop — so it runs first and the rest follow.

function firstThenQueued(prompts: StudioChatPromptDraft[]) {
  const retried = prompts.find((prompt) => prompt.id === "cq_new")!
  return [retried, ...prompts.filter((prompt) => prompt !== retried)]
    .map((prompt) => ({ ...prompt, queueDelivery: { state: "queued" as const } }))
}

test("L2-A round 4: a message put back after a failed send goes first when sent again, and the paused follow-ups follow", async () => {
  const harness = createH99SubmitHarness({
    isRunning: false,
    runId: null,
    followUpBehavior: "queue",
    retryOf: "cq_failed_first",
    queuedPrompts: [heldDraft("cq_test_it", "test it", "paused"), heldDraft("cq_ship_it", "ship it", "paused")],
    afterEnqueue: joinedAs("paused"),
    afterRetry: firstThenQueued,
  })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.ran, [], "it is queued, not run beside the paused follow-ups")
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.deepEqual(harness.probe.queueCommands, ["retry:cq_new"],
    "Retry on the row just queued moves it to the front and resumes the queue, in one step")
  assert.equal(harness.said(), "Sent again first. Your queued messages follow.")
  assert.equal(harness.failedSendRetryMarkers.peek("ws:conv"), null, "the retry is spent once it is sent")
})

test("L2-A round 4: with Steer and a live run, a retried message still keeps its place instead of being steered", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true,
    runId: "run_live_1",
    followUpBehavior: "steer",
    retryOf: "cq_failed_first",
    queuedPrompts: [],
    afterEnqueue: joinedAs("queued"),
    afterRetry: firstThenQueued,
  })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.steer, [], "a retry of the first message is not handed to a later message's run")
  assert.deepEqual(harness.probe.queued, ["second message"])
  assert.deepEqual(harness.probe.queueCommands, ["retry:cq_new"])
  assert.equal(harness.said(), "Sent again. It runs next.")
})

test("L2-A round 4: a retry the queue would not resume stays queued, and the paused sentence tells the truth", async () => {
  const harness = createH99SubmitHarness({
    isRunning: false,
    runId: null,
    followUpBehavior: "queue",
    retryOf: "cq_failed_first",
    queuedPrompts: [heldDraft("cq_test_it", "test it", "paused")],
    afterEnqueue: joinedAs("paused"),
    retryAdmits: false,
  })
  assert.equal(await harness.submit(), "accepted")
  assert.deepEqual(harness.probe.queueCommands, ["retry:cq_new"])
  assert.equal(harness.said(), "Your earlier messages are paused. Press Retry to send them in order.")
})

test("L2-A round 4: the retry marker belongs to the failed attempt: an edit keeps it, an empty box or another conversation does not", () => {
  const markers = createAgentChatFailedSendRetryMarkers()
  markers.attach("ws:A", "cq_failed_first")
  markers.observePrompt("ws:A", "change it — fixed the typo")
  assert.equal(markers.peek("ws:A"), "cq_failed_first", "fixing the words is still the same message being retried")
  assert.equal(markers.peek("ws:B"), null, "a draft in another conversation never carries it")
  markers.observePrompt("ws:A", "   ")
  assert.equal(markers.peek("ws:A"), null, "an emptied box ends the retry: what comes next is a new message")
  markers.attach("ws:A", "cq_failed_again")
  assert.equal(markers.take("ws:A"), "cq_failed_again")
  assert.equal(markers.take("ws:A"), null, "sent once, spent")
})

test("L2-A round 4: a retried send is queued first whenever something runs or waits; otherwise it simply runs", () => {
  const base = { hasMessage: true, runId: null } as const
  const plan = planAgentChatFollowUpSubmit as (input: Record<string, unknown>) => unknown
  assert.deepEqual(
    plan({ ...base, isRunning: false, followUpBehavior: "queue", pendingQueuedPromptCount: 2, retryOfFailedSend: true }),
    { kind: "queue", reason: "retry_first" },
  )
  assert.deepEqual(
    plan({ ...base, isRunning: true, runId: "run_1", followUpBehavior: "steer", pendingQueuedPromptCount: 0, retryOfFailedSend: true }),
    { kind: "queue", reason: "retry_first" },
    "not steered into a later message's run",
  )
  assert.deepEqual(
    plan({ ...base, isRunning: false, followUpBehavior: "queue", pendingQueuedPromptCount: 0, retryOfFailedSend: true }),
    { kind: "run" },
    "with nothing running or waiting, it is first already",
  )
  assert.deepEqual(
    plan({ ...base, isRunning: false, followUpBehavior: "queue", pendingQueuedPromptCount: 2, retryOfFailedSend: false }),
    { kind: "queue", reason: "queue_not_empty" },
    "without the marker the H99 rule applies",
  )
})

// ── L2-A round 5: an UNKNOWN outcome is never reported as "not sent" ────────
//
// Product probe (lane L2-D, flow 1, production build of 0.2.7778): a follow-up
// sent while the run's admission was held reached the server and WAS queued,
// but the answer was lost on the way back. The page never learned it, the
// words came back into the box, the person sent them again, and the message
// RAN TWICE. With the H99 code the page would even have said "Your message
// was not sent" — inviting that second send.
//
// Now: the queue client reads the queue before deciding (found → queued;
// definitely absent → not queued); only when even that fails does the send
// end "unknown", which keeps the words with a sentence that claims neither.
// And a resend of the SAME words reuses the exact same draft, so the server
// answers from its record instead of adding a second row.

test("L2-A round 5: a follow-up whose queue answer was lost is never called 'not sent': the words stay, and the sentence claims neither", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: null, followUpBehavior: "queue", queueOutcomes: ["unknown"],
  })
  const outcome = await harness.submit()
  assert.equal(outcome, "refused", "nothing was confirmed")
  assert.equal(harness.composerBody(), "second message", "the words stay where the person can see them")
  const said = harness.said()
  assert.doesNotMatch(said, /not sent/iu, `"not sent" invites the second send that runs it twice; said: ${said}`)
  assert.equal(said, "We could not confirm your message was queued. Check the queue before sending it again.")
})

test("L2-A round 5: sent again, the same words reuse the exact same draft, so the queue can only keep one", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: null, followUpBehavior: "queue", queueOutcomes: ["unknown", "admitted"],
  })
  assert.equal(await harness.submit(), "refused")
  assert.equal(await harness.submit(), "accepted", "the resend is admitted — or answered from the record")
  assert.deepEqual(harness.probe.reusedDrafts[0], null, "the first send builds its draft")
  assert.ok(harness.probe.reusedDrafts[1], "the resend hands the queue door the draft it already tried")
  assert.equal(harness.probe.reusedDrafts[1]?.id, harness.probe.attemptedDrafts[0]?.id,
    "same draft identity, so the server's idempotency record decides")
  assert.equal(harness.composerBody(), "")
})

test("L2-A round 5: edited words are a new message and are not tied to the unconfirmed one", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: null, followUpBehavior: "queue", queueOutcomes: ["unknown", "admitted"],
  })
  assert.equal(await harness.submit(), "refused")
  harness.type("second message, reworded")
  assert.equal(await harness.submit(), "accepted")
  assert.equal(harness.probe.reusedDrafts[1], null)
})

test("L2-A round 5: a steer whose delivery is unknown keeps the words and says so without claiming either outcome", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDelivery: "indeterminate",
  })
  assert.equal(await harness.submit(), "refused")
  assert.equal(harness.composerBody(), "second message")
  assert.equal(harness.said(), "We could not confirm your message reached the agent. Check the conversation before sending it again.")
})

test("L2-A round 5: an unconfirmed steer sent again after its run ended goes to the SAME run under the SAME identity, never as a new run", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDeliveries: ["indeterminate", "delivered"],
  })
  assert.equal(await harness.submit(), "refused")
  harness.setRunning(false)
  assert.equal(await harness.submit(), "accepted", "the harness's own record answers: it was delivered")
  const [first, resend] = harness.probe.steerAttempts
  assert.ok(first && resend)
  assert.equal(resend.runId, first.runId, "asked of the run it was aimed at")
  assert.equal(resend.messageId, first.messageId, "under the identity the harness recorded")
  assert.equal(resend.resend, true)
  assert.deepEqual(harness.probe.ran, [], "never started again as a new run")
  assert.deepEqual(harness.probe.queued, [], "never queued as a second copy")
})

test("L2-A round 5: when the run's own record says the unconfirmed steer never arrived, the words go out once as a new message", async () => {
  const harness = createH99SubmitHarness({
    isRunning: true, runId: "run_live_1", followUpBehavior: "steer", steerDeliveries: ["indeterminate", "refused"],
  })
  assert.equal(await harness.submit(), "refused")
  harness.setRunning(false)
  assert.equal(await harness.submit(), "accepted")
  assert.equal(harness.probe.steerAttempts.length, 2)
  assert.deepEqual(harness.probe.ran, ["second message"], "a definite no from the harness: sent once, as a new turn")
})
