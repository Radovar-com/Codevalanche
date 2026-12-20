/**
 * Messages sent while the agent works look like Claude Code (owner mockup,
 * 24 Oct 2026): the same user bubble as any message, with one quiet line --
 * "Read by the agent", or faded with "It will read this at the next step" --
 * ONE Send that picks steer or queue by itself, files riding a steer, Stop
 * with words in the box sending them now, and no toast for any of it.
 *
 * Pure models only; the mounted bubbles are pinned in
 * `codevalanche-studio-mid-run-message-mounted.test.mts`.
 */
import assert from "node:assert/strict"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as RO } from "../lib/localization/bundles/roStudio.ts"
import {
  presentCodevalancheStudioMidRunQueuedRow,
  presentCodevalancheStudioMidRunSteer,
} from "../app/studio/_components/codevalancheStudioMidRunMessageModel.ts"
import {
  AGENT_CHAT_STEER_RECHECK_DELAYS_MS,
  buildAgentChatSteerRecheckKey,
  forgetAgentChatSteerRecheck,
  scheduleAgentChatSteerRecheck,
} from "../app/studio/_components/containers/agentChatSteerAutoRecheck.ts"
import {
  canAgentChatStopAndRedirect,
  holdAgentChatSteerFilesFor,
  readAgentChatSteerFilesInFlight,
  selectAgentChatSteerMaterials,
  settleAgentChatSteerFilesFor,
  summarizeAgentChatSteerFiles,
} from "../app/studio/_components/containers/agentChatSteerFiles.ts"
import {
  canSteerWithAttachments,
  planAgentChatFollowUpSubmit,
} from "../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"
import { resolveCodevalancheComposerSteerAttempt } from "../lib/ai/codevalancheComposerFollowUpContract.ts"
import {
  computeSteerClientBodyIdentity,
  createSteerClientReceiptPort,
} from "../lib/agent/codevalancheSteerClientReceipt.ts"
import type { SteerClientRecord } from "../lib/agent/codevalancheSteerClientOutboxContract.ts"
import type { StudioChatPendingAttachment } from "../app/studio/_state/studioReducer.ts"

// ── the one line under the bubble ──────────────────────────────────────────

test("a steered message is a plain sent bubble until the agent reads it, then 'Read by the agent' (owner, 3 Nov 2026)", () => {
  for (const state of ["sending", "steering"] as const) {
    const waiting = presentCodevalancheStudioMidRunSteer({ state })
    assert.deepEqual({ ...waiting }, {
      phase: "waiting", faded: false, line: "", action: null, canEdit: false,
    }, `${state}: already with the harness, so no Edit`)
  }
  const read = presentCodevalancheStudioMidRunSteer({ state: "picked_up" })
  assert.deepEqual({ ...read }, { phase: "read", faded: false, line: EN["studio.midRun.readByAgent"], action: null, canEdit: false })
})

test("an unconfirmed steer says 'Checking…' with nothing to press, and offers Send again only once the checks are spent", () => {
  const checking = presentCodevalancheStudioMidRunSteer({ state: "unconfirmed" })
  assert.equal(checking.phase, "checking")
  assert.equal(checking.faded, true)
  assert.equal(checking.line, EN["studio.midRun.checking"])
  assert.equal(checking.action, null, "no button while the Studio is still asking by itself")
  const spent = presentCodevalancheStudioMidRunSteer({ state: "unconfirmed", retry: () => {} })
  assert.equal(spent.line, EN["studio.midRun.notConfirmed"])
  assert.equal(spent.action, "send_again")
})

test("queued rows: waiting is sent and says 'Queued' (no Edit); paused and failed are held with Retry on the first only; unknown is checking", () => {
  const waiting = presentCodevalancheStudioMidRunQueuedRow({ state: "queued", firstHeld: false, canRetry: true })
  assert.equal(waiting.line, EN["studio.core.queuedFollowUpStateQueued"], "mandate A2 (5 Dec 2026): the real state, Queued")
  assert.equal(waiting.faded, false)
  assert.equal(waiting.canEdit, false, "owner, 3 Nov 2026: once sent it is sent")
  assert.equal(waiting.action, null)

  const firstPaused = presentCodevalancheStudioMidRunQueuedRow({ state: "paused", firstHeld: true, canRetry: true })
  assert.equal(firstPaused.phase, "held")
  assert.equal(firstPaused.action, "retry")
  assert.equal(presentCodevalancheStudioMidRunQueuedRow({ state: "paused", firstHeld: false, canRetry: true }).action, null,
    "one Retry for the queue, on its first held message")
  assert.equal(presentCodevalancheStudioMidRunQueuedRow({ state: "failed", firstHeld: true, canRetry: false }).action, null,
    "no Retry where there is nothing to retry with -- never a disabled control")

  const unknown = presentCodevalancheStudioMidRunQueuedRow({ state: "delivery_unknown", firstHeld: false, canRetry: true })
  assert.equal(unknown.phase, "checking")
  assert.equal(unknown.canEdit, false)

  const blocked = presentCodevalancheStudioMidRunQueuedRow({ state: "blocked", firstHeld: false, canRetry: true, blockedReason: "  Waits for the folder  " })
  assert.equal(blocked.line, "Waits for the folder")
})

test("the Romanian lines are the owner's words", () => {
  assert.equal(RO["studio.midRun.readByAgent"], "Citit de agent")
  assert.equal(RO["studio.midRun.readsAtNextStep"], "Îl citește la următorul pas")
  assert.equal(RO["studio.midRun.delete"], "Șterge")
  assert.equal(RO["studio.composer.placeholderWhileRunning"], "Scrie oricând. Agentul citește la următorul pas.")
})

// ── the automatic re-check ─────────────────────────────────────────────────

test("an unconfirmed steer is checked again on a bounded schedule, never twice at once, then the person decides", () => {
  const key = buildAgentChatSteerRecheckKey("w:c", { runId: "run-1", messageId: "m-1" })
  forgetAgentChatSteerRecheck(key)
  const waits: number[] = []
  let pending: (() => void) | null = null
  let checks = 0
  const schedule = (run: () => void, delayMs: number) => { waits.push(delayMs); pending = run }
  const ask = () => scheduleAgentChatSteerRecheck({ key, check: () => { checks += 1 }, schedule })
  for (let index = 0; index < AGENT_CHAT_STEER_RECHECK_DELAYS_MS.length; index += 1) {
    assert.equal(ask(), true)
    assert.equal(ask(), true, "a second ask while one waits does not double the schedule")
    const run = pending as (() => void) | null
    pending = null
    run?.()
  }
  assert.deepEqual(waits, [...AGENT_CHAT_STEER_RECHECK_DELAYS_MS])
  assert.equal(checks, AGENT_CHAT_STEER_RECHECK_DELAYS_MS.length)
  assert.equal(ask(), false, "spent: the bubble now offers Send again")
  forgetAgentChatSteerRecheck(key)
  assert.equal(ask(), true, "an answer (or a manual Send again) starts afresh")
  forgetAgentChatSteerRecheck(key)
})

test("a check taken back before it fires (answered, or sent again by hand) does nothing, even after a fresh round started", () => {
  const key = buildAgentChatSteerRecheckKey("w:c", { runId: "run-1", messageId: "m-forget" })
  forgetAgentChatSteerRecheck(key)
  const planned: Array<() => void> = []
  let checks = 0
  const schedule = (run: () => void) => { planned.push(run) }
  const ask = () => scheduleAgentChatSteerRecheck({ key, check: () => { checks += 1 }, schedule })
  assert.equal(ask(), true)
  forgetAgentChatSteerRecheck(key)
  planned.shift()!()
  assert.equal(checks, 0, "answered meanwhile: nothing to check")
  assert.equal(ask(), true, "a fresh round")
  forgetAgentChatSteerRecheck(key)
  assert.equal(ask(), true, "sent again by hand, unknown again: another fresh round")
  planned.shift()!()
  assert.equal(checks, 0, "the taken-back check of the earlier round stays silent")
  planned.shift()!()
  assert.equal(checks, 1, "the fresh round's own check runs")
  forgetAgentChatSteerRecheck(key)
})

// ── files ride a steer ─────────────────────────────────────────────────────

function file(localId: string, overrides: Partial<StudioChatPendingAttachment> = {}): StudioChatPendingAttachment {
  return {
    localId, id: `att-${localId}`, batchId: "batch-1", fileName: `${localId}.png`, mimeType: "image/png",
    sizeBytes: 10, kind: "image", previewUrl: null, status: "ready", error: null, ...overrides,
  }
}

test("files ride a steer as attachment-store references where the live harness takes them", () => {
  assert.equal(canSteerWithAttachments("claude-code"), true)
  assert.equal(canSteerWithAttachments("codex"), true)
  assert.equal(canSteerWithAttachments("deepseek-harness"), false)
  assert.deepEqual(selectAgentChatSteerMaterials("claude-code", []), [], "no files: an empty list, still steerable")
  assert.deepEqual(selectAgentChatSteerMaterials("claude-code", [file("a"), file("b")]), [
    { type: "attachment", batchId: "batch-1", id: "att-a" },
    { type: "attachment", batchId: "batch-1", id: "att-b" },
  ])
})

test("files that cannot ride a steer keep the message in the queue with them", () => {
  assert.equal(selectAgentChatSteerMaterials("deepseek-harness", [file("a")]), null, "the harness takes no files live")
  assert.equal(selectAgentChatSteerMaterials("claude-code", [file("a", { status: "uploading", id: null })]), null, "still uploading")
  assert.equal(selectAgentChatSteerMaterials("claude-code", [file("a"), file("b", { batchId: "batch-2" })]), null, "one batch only")
  assert.equal(selectAgentChatSteerMaterials("claude-code", Array.from({ length: 13 }, (_, i) => file(`f${i}`))), null, "at most twelve")
  assert.equal(selectAgentChatSteerMaterials("claude-code", Array.from({ length: 12 }, (_, i) => file(`f${i}`)))?.length, 12)

  const base = {
    isRunning: true, hasActiveRun: true, runId: "run-1", followUpBehavior: "steer" as const,
    pendingQueuedPromptCount: 0, runnableQueuedPromptCount: 0, hasMessage: true, message: "look", hasAttachments: true,
    steerSupported: true, retryOfFailedSend: false, runHeldAfterAnswer: false, sameModelAsRun: true, selectedModelDiffersFromRun: false,
  }
  assert.equal(planAgentChatFollowUpSubmit({ ...base, steerAttachmentsSupported: true } as never).kind, "steer")
  assert.equal(planAgentChatFollowUpSubmit({ ...base, steerAttachmentsSupported: false } as never).kind, "queue")
})

test("a steered message's files are held while it travels, and given back on its answer", () => {
  holdAgentChatSteerFilesFor("m-files", "w:c", ["a", "b"])
  assert.deepEqual([...readAgentChatSteerFilesInFlight("w:c")].sort(), ["a", "b"], "the next message typed meanwhile never carries them again")
  assert.deepEqual(settleAgentChatSteerFilesFor("m-files"), { conversationKey: "w:c", localIds: ["a", "b"] })
  assert.equal(readAgentChatSteerFilesInFlight("w:c").size, 0)
  assert.equal(settleAgentChatSteerFilesFor("m-files"), null, "settled once")
  assert.deepEqual(summarizeAgentChatSteerFiles([file("a"), file("x", { id: null })]).map((chip) => chip.fileName), ["a.png"],
    "the bubble's chips: only files with a stored id, names and kinds, never bytes")
})

test("the same words with other files are another message; the same words and files keep their identity", () => {
  const materials = [{ type: "attachment" as const, batchId: "b", id: "1" }]
  let ids = 0
  const build = () => `m-${++ids}`
  const first = resolveCodevalancheComposerSteerAttempt({ pending: null, runId: "r", message: "hi", buildMessageId: build, materials })
  assert.deepEqual(first, { runId: "r", message: "hi", messageId: "m-1", materials })
  assert.equal(resolveCodevalancheComposerSteerAttempt({ pending: first, runId: "r", message: "hi", buildMessageId: build, materials }), first)
  assert.equal(resolveCodevalancheComposerSteerAttempt({ pending: first, runId: "r", message: "hi", buildMessageId: build }).messageId, "m-2")
  const now = resolveCodevalancheComposerSteerAttempt({ pending: first, runId: "r", message: "hi", buildMessageId: build, materials, mode: "now" })
  assert.equal(now.messageId, "m-1", "how it goes is not part of what it is")
  assert.equal(now.mode, "now")
})

// ── Stop with words in the box ─────────────────────────────────────────────

test("Stop with words in the box stops and sends them now, only where the harness can; an empty box only stops", () => {
  const go = { harnessId: "claude-code", isRunning: true, steerSupported: true, message: "no, use the other file" }
  assert.equal(canAgentChatStopAndRedirect(go), true)
  assert.equal(canAgentChatStopAndRedirect({ ...go, message: "   " }), false, "empty box: Stop as today")
  assert.equal(canAgentChatStopAndRedirect({ ...go, isRunning: false }), false)
  assert.equal(canAgentChatStopAndRedirect({ ...go, steerSupported: false }), false)
  assert.equal(canAgentChatStopAndRedirect({ ...go, harnessId: "deepseek-harness" }), false)
  assert.equal(canAgentChatStopAndRedirect({ ...go, message: "/compact" }), false, "a session command waits for the turn")
})

// ── the wire: materials in the body identity, mode beside it ───────────────

function record(input: { message: string; materials?: SteerClientRecord["materials"]; bodyIdentity: string }): SteerClientRecord {
  return {
    version: 1, key: "k", namespace: "n", createdAt: "2026-10-24T10:00:00.000Z", phase: "prepared", attemptId: null, receipt: null, reason: null,
    identity: {
      authorityKey: "a", tenantId: "t", userId: "u", workspaceId: "w", conversationId: "c", intentId: "m-1", runId: "run-1",
      turnId: null, harnessId: "claude-code", driverId: "d", accountKey: "acc", modelId: "model",
    },
    draftRevision: "1", message: input.message, bodyIdentity: input.bodyIdentity, materials: input.materials ?? [], attachmentSnapshot: null,
  }
}

test("the steer request carries the files and the 'now' mode; the files are part of the body identity, the mode is not", async () => {
  const materials = [{ type: "attachment", batchId: "b", id: "1" }]
  const withFiles = await computeSteerClientBodyIdentity("look", materials)
  assert.notEqual(withFiles, await computeSteerClientBodyIdentity("look"))
  const sent: unknown[] = []
  const port = createSteerClientReceiptPort({
    isCurrent: () => true,
    transport: { send: async (input) => { sent.push(input); return {} }, lookup: async (input) => { sent.push(input); return {} } },
    modeOf: () => "now",
  })
  await port.send(record({ message: "look", materials, bodyIdentity: withFiles }))
  await port.lookup(record({ message: "look", materials, bodyIdentity: withFiles }))
  assert.deepEqual(sent, [
    { runId: "run-1", messageId: "m-1", message: "look", materials, action: "deliver", mode: "now" },
    { runId: "run-1", messageId: "m-1", message: "look", materials, action: "reconcile" },
  ], "a reconcile only asks; it never stops the turn again")

  const mismatch = await port.send(record({ message: "look", materials, bodyIdentity: await computeSteerClientBodyIdentity("look") }))
  const view = await port.inspect(mismatch, record({ message: "look", materials, bodyIdentity: await computeSteerClientBodyIdentity("look") }))
  assert.equal(view.kind, "refused", "files outside the identity are refused before anything is sent")
  assert.equal(sent.length, 2)
})
