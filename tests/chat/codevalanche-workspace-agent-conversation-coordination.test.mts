// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  beginAgentConversationCoordinationPublication,
  completeAgentConversationCoordinationPublication,
  deliverAgentConversationCoordinationMessages,
  listAgentConversationCoordinationMessages,
  readAgentConversationCoordinationInbox,
} from "../../lib/codevalanche/workspace/workspaceAgentConversationCoordination.ts"
import {
  createWorkspaceConversation,
  DEFAULT_WORKSPACE_CONVERSATION_ID,
  listWorkspaceConversations,
  touchWorkspaceConversation,
} from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { buildWorkspaceConversationReport } from "../../lib/codevalanche/workspace/workspaceConversation.ts"
import { listWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { withCodevalancheWorkspaceMutationLock } from
  "../../lib/codevalanche/workspace/workspaceMutationMutex.ts"
import { withWorkspaceAtomicWriteTestObserver } from
  "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { readWorkspaceAgentLoopHistory } from
  "../../lib/codevalanche/workspace/workspaceAgentLoopHistory.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import {
  completeCodevalancheWorkspacePeerRun,
  listCodevalancheWorkspacePeerRuns,
  registerCodevalancheWorkspacePeerRun,
} from "../../lib/codevalanche/workspace/workspaceAgentCoordinationPeerRegistry.ts"
import { createCodevalancheWorkspaceWithLegacyGeneral } from "../_helpers/legacyGeneralConversation.mts"

test("agent conversation coordination delivers a neutral message into the target conversation", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Coordination workspace",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const target = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Reviewer agent",
    })

    const delivered = await deliverAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
      fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      fromRunId: "cwal_sender",
      fromDriverRunId: "cwad_sender",
      modelId: "any-provider:any-model",
      messages: [{
        toConversationId: target.id,
        body: "Please verify the incident queue filters after my next write.",
      }],
    })

    assert.equal(delivered.length, 1)
    assert.equal(delivered[0]?.toConversationId, target.id)

    const ledger = await listAgentConversationCoordinationMessages({ workspaceId: workspace.id })
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0]?.body, "Please verify the incident queue filters after my next write.")

    const targetMessages = await listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: target.id,
    })
    assert.equal(targetMessages.length, 1)
    assert.equal(targetMessages[0]?.role, "assistant")
    assert.equal(targetMessages[0]?.title, "Agent coordination message")
    assert.equal(targetMessages[0]?.runId, null)
    assert.match(targetMessages[0]?.body || "", /From General/)
    assert.match(targetMessages[0]?.body || "", /incident queue filters/)

    const runHistory = await readWorkspaceAgentLoopHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    assert.deepEqual(
      runHistory.runs,
      [],
      "passive coordination receipt must not create a recipient agent run",
    )

    const report = await buildWorkspaceConversationReport(workspace.id, target.id, {
      includeReadinessEntry: false,
    })
    assert.equal(report.entries.at(-1)?.kind, "agent")
    assert.equal(report.entries.at(-1)?.status, "neutral")
    assert.equal(report.entries.at(-1)?.relatedId, null)
    assert.match(report.entries.at(-1)?.body || "", /incident queue filters/)
  })
})

test("coordination transcript append failure leaves one recoverable inbox entry", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspace({
      name: "Recoverable coordination transcript",
      templateId: "general_code_project",
    })
    const target = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Recipient" })
    const delivery = {
      workspaceId: workspace.id,
      fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      fromRunId: "run_transcript_retry",
      modelId: "codex:test",
      publicationId: "native-peer:run_transcript_retry:call-1",
      nativeDelivery: true,
      messages: [{ toConversationId: target.id, body: "Repair this transcript." }],
    } as const
    const transcriptPath = path.join(workspace.rootDir, ".creator", "conversation-messages.json")
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: writePath }) => {
      if (path.resolve(writePath) === path.resolve(transcriptPath)) throw new Error("injected_transcript_append_failure")
    }, () => deliverAgentConversationCoordinationMessages(delivery), "before"), /injected_transcript_append_failure/)
    const inbox = await listAgentConversationCoordinationMessages({ workspaceId: workspace.id })
    assert.equal(inbox.length, 1)
    assert.equal((await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: target.id })).length, 0)

    await deliverAgentConversationCoordinationMessages(delivery)
    const transcript = await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: target.id })
    assert.equal((await listAgentConversationCoordinationMessages({ workspaceId: workspace.id })).length, 1)
    assert.equal(transcript.length, 1)
    assert.equal(transcript[0]?.id, `agent-coordination:${inbox[0]?.id}`)
  })
})

test("inbox batch failure leaves more than 30 pending messages intact, then acknowledges only the returned page", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspace({ name: "Atomic inbox", templateId: "general_code_project" })
    const ledgerPath = path.join(workspace.rootDir, ".creator", "agent-conversation-coordination.json")
    const entries = Array.from({ length: 35 }, (_, index) => ({
      id: `pending-${index}`, workspaceId: workspace.id, fromConversationId: "sender", toConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      fromRunId: "sender-run", fromDriverRunId: null, modelId: "codex:test", body: `Message ${index}`,
      createdAt: new Date(index * 1000).toISOString(), deliveredAt: new Date(index * 1000).toISOString(),
      runtimeDelivery: { state: "pending", runId: null, via: null, updatedAt: new Date(index * 1000).toISOString() },
    }))
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
    await fs.writeFile(ledgerPath, JSON.stringify({ workspaceId: workspace.id, messages: entries, publications: [], harnessOperations: { version: 1, operations: [] } }))
    const read = () => readAgentConversationCoordinationInbox({ workspaceId: workspace.id,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID, runId: "reader-run" })
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: writePath }) => {
      if (path.resolve(writePath) === path.resolve(ledgerPath)) throw new Error("injected_inbox_write_failure")
    }, read, "before"), /injected_inbox_write_failure/)
    assert.equal((await listAgentConversationCoordinationMessages({ workspaceId: workspace.id }))
      .filter(message => message.runtimeDelivery?.state === "pending").length, 35)
    const first = await withWorkspaceAtomicWriteTestObserver(({ path: writePath }) => {
      if (path.resolve(writePath) === path.resolve(ledgerPath)) throw new Error("injected_post_ack_receipt_failure")
    }, read)
    assert.deepEqual(first.messages.map(message => message.id), Array.from({ length: 30 }, (_, index) => `pending-${index}`))
    assert.ok(first.messages.every(message => message.runtimeDelivery?.state === "accepted"
      && message.runtimeDelivery.via === "inbox" && message.runtimeDelivery.runId === "reader-run"))
    const second = await read()
    assert.deepEqual(second.messages.slice(0, 5).map(message => message.id), ["pending-30", "pending-31", "pending-32", "pending-33", "pending-34"])
  })
})

test("coordination delivery is content-addressed for same-turn replay and aborts before commit", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Coordination delivery boundary",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const target = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Idempotent recipient",
    })
    const delivery = {
      workspaceId: workspace.id,
      fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      fromRunId: "cwal_idempotent_sender",
      modelId: "codex:gpt-5.4",
      messages: [{
        toConversationId: target.id,
        body: "Persist this coordination exactly once.",
      }],
    } as const

    const first = await deliverAgentConversationCoordinationMessages(delivery)
    const replay = await deliverAgentConversationCoordinationMessages(delivery)
    assert.equal(replay[0]?.id, first[0]?.id)
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })).length, 1)
    assert.equal((await listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: target.id,
    })).length, 1)

    const controller = new AbortController()
    controller.abort("codevalanche_desktop_cancelled_by_user")
    await assert.rejects(
      deliverAgentConversationCoordinationMessages({
        ...delivery,
        fromRunId: "cwal_aborted_sender",
        messages: [{
          toConversationId: target.id,
          body: "This abandoned publication must not commit.",
        }],
        signal: controller.signal,
      }),
      (error: unknown) =>
        error instanceof Error
        && error.name === "AbortError"
        && error.message === "codevalanche_desktop_cancelled_by_user",
    )
    assert.equal((await listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: target.id,
    })).length, 1)
  })
})

test("workspace mutation lock aborts a queued coordination updater before admission", async () => {
  const lockKey = "workspace_queued_abort:ledger:.creator/agent-conversation-coordination.json"
  let releaseHeldLock!: () => void
  const heldLockRelease = new Promise<void>((resolve) => {
    releaseHeldLock = resolve
  })
  let markLockEntered!: () => void
  const lockEntered = new Promise<void>((resolve) => {
    markLockEntered = resolve
  })
  const heldLock = withCodevalancheWorkspaceMutationLock(lockKey, async () => {
    markLockEntered()
    await heldLockRelease
  })
  await lockEntered

  const controller = new AbortController()
  let updaterStarted = false
  const abortableLock = withCodevalancheWorkspaceMutationLock as unknown as <T>(
    key: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>
  const publication = abortableLock(lockKey, async () => {
    updaterStarted = true
  }, controller.signal)
  controller.abort("codevalanche_desktop_cancelled_by_user")
  const outcome = await Promise.race([
    publication.then(
      () => "resolved",
      (error) => (error instanceof Error && error.name === "AbortError" ? "aborted" : "failed"),
    ),
    new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 150)),
  ])

  releaseHeldLock()
  await heldLock
  await publication.catch(() => undefined)
  assert.equal(outcome, "aborted")
  assert.equal(updaterStarted, false)
})

test("coordination handoff above the former 4K boundary persists and reaches the peer exactly", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Large coordination workspace",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const target = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Large-result reviewer",
    })
    const body = `Canonical child handoff.\n${"full-coordination-evidence\n".repeat(250)}`

    const delivered = await deliverAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
      fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      fromRunId: "cwal_large_sender",
      modelId: "claude:claude-sonnet-5",
      messages: [{ toConversationId: target.id, body }],
    })
    assert.equal(delivered[0]?.body, body)
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    }))[0]?.body, body)
    assert.ok((await listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: target.id,
    }))[0]?.body.endsWith(body))

  })
})

test("structured coordination peer registry exposes and completes exact peer identities", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Native active coordination context",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const peer = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Native peer",
    })
    await registerCodevalancheWorkspacePeerRun({
      workspaceId: workspace.id,
      conversationId: peer.id,
      runId: "run_native_peer",
      provider: "codex",
      modelId: "codex:gpt-5.4",
    })
    const active = await listCodevalancheWorkspacePeerRuns({ workspaceId: workspace.id })
    assert.equal(active.length, 1)
    assert.equal(active[0]?.conversationId, peer.id)
    assert.equal(active[0]?.runId, "run_native_peer")
    await completeCodevalancheWorkspacePeerRun({
      workspaceId: workspace.id,
      runId: "run_native_peer",
    })
    assert.deepEqual(await listCodevalancheWorkspacePeerRuns({ workspaceId: workspace.id }), [])
  })
})

test("legacy creator peer provider is normalized while unknown providers fail closed", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspace({ name: "Legacy peer", templateId: "general_code_project" })
    const now = new Date().toISOString()
    await fs.mkdir(path.join(workspace.rootDir, ".creator"), { recursive: true })
    await fs.writeFile(path.join(workspace.rootDir, ".creator", "agent-peer-runs.json"), JSON.stringify([{
      workspaceId: workspace.id, conversationId: "legacy-conversation", runId: "legacy-run", parentRunId: null,
      provider: "creator", modelId: "legacy:model", registeredAt: now, updatedAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }]))
    const peers = await listCodevalancheWorkspacePeerRuns({ workspaceId: workspace.id })
    assert.equal(peers[0]?.provider, "codevalanche")
    await fs.writeFile(path.join(workspace.rootDir, ".creator", "agent-peer-runs.json"), "[{}]")
    await assert.rejects(listCodevalancheWorkspacePeerRuns({ workspaceId: workspace.id }))
  })
})

test("workspace conversation creation is exactly-once for a server-owned idempotency key", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Idempotent conversation creation",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const first = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Reviewer",
      idempotencyKey: "run_native_create:0:Reviewer:Audit queue",
    })
    const second = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Different title must not fork a duplicate",
      idempotencyKey: "run_native_create:0:Reviewer:Audit queue",
    })

    assert.equal(second.id, first.id)
    assert.equal(second.title, "Reviewer")
  })
})

test("structured publication resumes stable conversation actions after the second creation fails", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Recoverable native conversation publication",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const baseDeps = createStructuredCoordinationPublicationDeps()
    let failSecondCreation = true
    let creationCalls = 0
    const deps = {
      ...baseDeps,
      async createConversation(input: Parameters<NonNullable<typeof baseDeps.createConversation>>[0]) {
        creationCalls += 1
        if (failSecondCreation && creationCalls === 2) {
          failSecondCreation = false
          throw new Error("injected_second_creation_failure")
        }
        return baseDeps.createConversation!(input)
      },
    }
    const publicationPlan = {
      messages: [],
      newConversations: [
        { title: "Reviewer Alpha", body: "Review alpha." },
        { title: "Reviewer Beta", body: "Review beta." },
      ],
    }
    const prepareTurn = (runId: string, retryOfRunId?: string) => prepareStructuredCoordinationPublication({
      workspaceId: workspace.id,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      runId,
      modelId: "codex:gpt-5.5",
      ...(retryOfRunId ? { retryOfRunId } : {}),
    }, deps)

    const firstTurn = await prepareTurn("run_partial_creation_first")
    await assert.rejects(
      () => firstTurn.publish(publicationPlan),
      /codevalanche_structured_coordination_partial_publication/,
    )
    const afterPartial = await listWorkspaceConversations({
      workspaceId: workspace.id,
      archived: "include",
    })
    const firstReviewer = afterPartial.find((conversation) => conversation.title === "Reviewer Alpha")
    assert.ok(firstReviewer)
    assert.equal(afterPartial.filter((conversation) => conversation.title.startsWith("Reviewer ")).length, 1)
    const partialLedger = JSON.parse(await fs.readFile(path.join(
      workspace.rootDir,
      ".creator",
      "agent-conversation-coordination.json",
    ), "utf8")) as {
      publications: Array<{ id: string; fromRunId: string; status: string }>
    }
    assert.equal(partialLedger.publications.length, 1)
    assert.equal(partialLedger.publications[0]?.fromRunId, "run_partial_creation_first")
    assert.equal(partialLedger.publications[0]?.status, "pending")
    const partialPublicationId = partialLedger.publications[0]!.id

    const independentWhilePending = await prepareTurn("run_independent_pending_creation")
    await independentWhilePending.publish(publicationPlan)
    const afterIndependentWhilePending = await listWorkspaceConversations({
      workspaceId: workspace.id,
      archived: "include",
    })
    assert.equal(
      afterIndependentWhilePending.filter((conversation) => conversation.title.startsWith("Reviewer ")).length,
      3,
      "an independent identical run must not resume a pending publication without explicit lineage",
    )

    const retryTurn = await prepareTurn(
      "run_partial_creation_retry",
      "run_partial_creation_first",
    )
    const resumed = await retryTurn.publish(publicationPlan)
    assert.equal(resumed.deliveredCount, 2)
    const afterResume = await listWorkspaceConversations({
      workspaceId: workspace.id,
      archived: "include",
    })
    const reviewers = afterResume.filter((conversation) => conversation.title.startsWith("Reviewer "))
    assert.equal(reviewers.length, 4)
    assert.ok(reviewers.some((conversation) => conversation.id === firstReviewer.id))
    const resumedLedger = JSON.parse(await fs.readFile(path.join(
      workspace.rootDir,
      ".creator",
      "agent-conversation-coordination.json",
    ), "utf8")) as {
      publications: Array<{ id: string; fromRunId: string; status: string }>
    }
    assert.equal(resumedLedger.publications.length, 2)
    const resumedPublication = resumedLedger.publications.find((entry) => entry.id === partialPublicationId)
    assert.equal(resumedPublication?.fromRunId, "run_partial_creation_first")
    assert.equal(resumedPublication?.status, "completed")
    for (const reviewer of reviewers) {
      const messages = await listWorkspaceConversationMessages({
        workspaceId: workspace.id,
        conversationId: reviewer.id,
      })
      assert.equal(messages.length, 1)
      assert.equal(messages[0]?.runId, null)
    }

    const independentTurn = await prepareTurn("run_independent_identical_creation")
    await independentTurn.publish(publicationPlan)
    const afterIndependent = await listWorkspaceConversations({
      workspaceId: workspace.id,
      archived: "include",
    })
    assert.equal(
      afterIndependent.filter((conversation) => conversation.title.startsWith("Reviewer ")).length,
      6,
      "a completed publication must not suppress a later intentional identical run",
    )
  })
})

test("structured publication resumes stable delivery actions after the first destination commits", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Recoverable native delivery publication",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const alpha = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Delivery Alpha",
    })
    const beta = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Delivery Beta",
    })
    const baseDeps = createStructuredCoordinationPublicationDeps()
    let failAfterFirstDelivery = true
    const deps = {
      ...baseDeps,
      async deliverMessages(input: Parameters<typeof baseDeps.deliverMessages>[0]) {
        if (failAfterFirstDelivery) {
          failAfterFirstDelivery = false
          await baseDeps.deliverMessages({
            ...input,
            messages: input.messages.slice(0, 1),
          })
          throw new Error("injected_second_delivery_failure")
        }
        return baseDeps.deliverMessages(input)
      },
    }
    const publicationPlan = {
      messages: [
        { toConversationId: alpha.id, body: "ALPHA UPDATE" },
        { toConversationId: beta.id, body: "BETA UPDATE" },
      ],
      newConversations: [],
    }
    const prepareTurn = (runId: string, retryOfRunId?: string) => prepareStructuredCoordinationPublication({
      workspaceId: workspace.id,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      runId,
      modelId: "codex:gpt-5.5",
      ...(retryOfRunId ? { retryOfRunId } : {}),
    }, deps)

    const firstTurn = await prepareTurn("run_partial_delivery_first")
    await assert.rejects(
      () => firstTurn.publish(publicationPlan),
      /codevalanche_structured_coordination_partial_publication/,
    )
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })).length, 1)

    const independentWhilePending = await prepareTurn("run_independent_pending_delivery")
    await independentWhilePending.publish(publicationPlan)
    assert.equal(
      (await listAgentConversationCoordinationMessages({ workspaceId: workspace.id })).length,
      3,
      "an independent identical run must publish its own messages while an older publication is pending",
    )

    const retryTurn = await prepareTurn(
      "run_partial_delivery_retry",
      "run_partial_delivery_first",
    )
    const resumed = await retryTurn.publish(publicationPlan)
    assert.equal(resumed.deliveredCount, 2)
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })).length, 4)
    for (const recipient of [alpha, beta]) {
      const messages = await listWorkspaceConversationMessages({
        workspaceId: workspace.id,
        conversationId: recipient.id,
      })
      assert.equal(messages.length, 2)
      assert.equal(messages[0]?.runId, null)
    }

    const independentTurn = await prepareTurn("run_independent_identical_delivery")
    await independentTurn.publish(publicationPlan)
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })).length, 6)
    for (const recipient of [alpha, beta]) {
      const messages = await listWorkspaceConversationMessages({
        workspaceId: workspace.id,
        conversationId: recipient.id,
      })
      assert.equal(messages.length, 3)
      assert.ok(messages.every((message) => message.runId === null))
    }
  })
})

test("pending publication capacity fails visibly without evicting recoverable work", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Coordination pending capacity",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    for (let index = 0; index < 200; index += 1) {
      await beginAgentConversationCoordinationPublication({
        workspaceId: workspace.id,
        fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
        fromRunId: `run_pending_capacity_${index}`,
        modelId: "codex:gpt-5.5",
        plan: {
          messages: [{
            toConversationId: `conversation_capacity_${index}`,
            body: `Pending recoverable message ${index}`,
          }],
          newConversations: [],
        },
      })
    }

    await assert.rejects(
      () => beginAgentConversationCoordinationPublication({
        workspaceId: workspace.id,
        fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
        fromRunId: "run_pending_capacity_overflow",
        modelId: "codex:gpt-5.5",
        plan: {
          messages: [{
            toConversationId: "conversation_capacity_overflow",
            body: "This request must fail visibly without evicting pending recovery.",
          }],
          newConversations: [],
        },
      }),
      /codevalanche_native_coordination_pending_publication_capacity:200:explicit_recovery_required/,
    )

    const ledger = JSON.parse(await fs.readFile(path.join(
      workspace.rootDir,
      ".creator",
      "agent-conversation-coordination.json",
    ), "utf8")) as {
      publications: Array<{ status: string; fromRunId: string }>
    }
    assert.equal(ledger.publications.length, 200)
    assert.ok(ledger.publications.every((publication) => publication.status === "pending"))
    assert.equal(
      ledger.publications.some((publication) => publication.fromRunId === "run_pending_capacity_overflow"),
      false,
    )
  })
})

test("structured publication reconciles a native write that commits before receipt observation rejects", async () => {
  await assertPostRenamePublicationReconciliation("directory-sync")
})

test("structured publication reconciles a committed native write when lock ownership is lost before release", async () => {
  await assertPostRenamePublicationReconciliation("lock-release")
})

test("structured publication reconciles a committed rename before another allowed writer can change the ledger", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: "Post-rename native publication with concurrent writer",
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const target = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Post-rename concurrent target",
    })
    const ledgerPath = path.join(
      workspace.rootDir,
      ".creator",
      "agent-conversation-coordination.json",
    )
    let postRenameRejected = false
    let concurrentWriter: Promise<unknown> | null = null

    const turn = await prepareStructuredCoordinationPublication({
      workspaceId: workspace.id,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      runId: "run_post_rename_original_writer",
      modelId: "codex:gpt-5.5",
    })
    const published = await withWorkspaceAtomicWriteTestObserver(async ({ path: writePath }) => {
      if (!postRenameRejected && path.resolve(writePath) === path.resolve(ledgerPath)) {
        postRenameRejected = true
        concurrentWriter = deliverAgentConversationCoordinationMessages({
          workspaceId: workspace.id,
          fromConversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
          fromRunId: "run_allowed_concurrent_writer",
          modelId: "codex:gpt-5.5",
          messages: [{ toConversationId: target.id, body: "CONCURRENT-WRITER" }],
        })
        throw new Error("injected_post_publication_receipt_failure")
      }
    }, () => turn.publish({
        messages: [{
          toConversationId: target.id,
          body: "ORIGINAL-WRITER",
        }],
        newConversations: [],
      }))
    await concurrentWriter

    assert.equal(postRenameRejected, true)
    assert.equal(published.deliveredCount, 1)
    const coordination = await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })
    assert.deepEqual(
      coordination.map((message) => message.body).sort(),
      ["CONCURRENT-WRITER", "ORIGINAL-WRITER"],
    )
  })
})

async function assertPostRenamePublicationReconciliation(
  failure: "directory-sync" | "lock-release",
) {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspaceWithLegacyGeneral({
      name: `Post-rename structured publication ${failure}`,
      templateId: "general_code_project",
    })
    await touchWorkspaceConversation({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      acceptedMessage: { id: "msg_general_seed", createdAt: new Date().toISOString(), phase: "terminal" },
    })
    const target = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Post-rename target",
    })
    const ledgerPath = path.join(
      workspace.rootDir,
      ".creator",
      "agent-conversation-coordination.json",
    )
    let postRenameRejected = false
    const turn = await prepareStructuredCoordinationPublication({
      workspaceId: workspace.id,
      conversationId: DEFAULT_WORKSPACE_CONVERSATION_ID,
      runId: `run_post_rename_${failure}`,
      modelId: "codex:gpt-5.5",
    })
    const published = await withWorkspaceAtomicWriteTestObserver(async ({ path: writePath }) => {
      if (!postRenameRejected && path.resolve(writePath) === path.resolve(ledgerPath)) {
        postRenameRejected = true
        if (failure === "lock-release") {
          await fs.rm(`${ledgerPath}.lock`, { recursive: true, force: true })
        }
        throw new Error(`injected_post_publication_${failure}_failure`)
      }
    }, () => turn.publish({
        messages: [{
          toConversationId: target.id,
          body: "POST-RENAME",
        }],
        newConversations: [],
      }))

    assert.equal(postRenameRejected, true)
    assert.equal(published.deliveredCount, 1)
    assert.equal((await listAgentConversationCoordinationMessages({
      workspaceId: workspace.id,
    })).length, 1)
    const messages = await listWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: target.id,
    })
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.runId, null)
    assert.match(messages[0]?.body || "", /POST-RENAME/)
  })
}

type StructuredCoordinationPlan = {
  messages: Array<{ toConversationId: string; body: string }>
  newConversations: Array<{ title: string; body: string }>
}

function createStructuredCoordinationPublicationDeps() {
  return {
    createConversation: createWorkspaceConversation,
    deliverMessages: deliverAgentConversationCoordinationMessages,
  }
}

function prepareStructuredCoordinationPublication(
  input: {
    workspaceId: string
    conversationId: string
    runId: string
    retryOfRunId?: string
    modelId: string
  },
  deps = createStructuredCoordinationPublicationDeps(),
) {
  return {
    async publish(plan: StructuredCoordinationPlan) {
      const publication = await beginAgentConversationCoordinationPublication({
        workspaceId: input.workspaceId,
        fromConversationId: input.conversationId,
        fromRunId: input.runId,
        retryOfRunId: input.retryOfRunId,
        modelId: input.modelId,
        plan,
      })
      try {
        const createdConversationIds: string[] = []
        for (const [index, draft] of plan.newConversations.entries()) {
          const conversation = await deps.createConversation({
            workspaceId: input.workspaceId,
            title: draft.title,
            idempotencyKey: `${publication.id}:conversation:${index}`,
          })
          createdConversationIds.push(conversation.id)
          if (draft.body) {
            await deps.deliverMessages({
              workspaceId: input.workspaceId,
              fromConversationId: input.conversationId,
              fromRunId: publication.fromRunId,
              modelId: input.modelId,
              publicationId: `${publication.id}:conversation:${index}`,
              messages: [{ toConversationId: conversation.id, body: draft.body }],
            })
          }
        }
        const delivered = await deps.deliverMessages({
          workspaceId: input.workspaceId,
          fromConversationId: input.conversationId,
          fromRunId: publication.fromRunId,
          modelId: input.modelId,
          publicationId: publication.id,
          messages: plan.messages,
        })
        const deliveredCount = createdConversationIds.length + delivered.length
        await completeAgentConversationCoordinationPublication({
          workspaceId: input.workspaceId,
          publicationId: publication.id,
          deliveredCount,
          createdConversationIds,
        })
        return { deliveredCount, createdConversationIds }
      } catch (error) {
        throw new Error("codevalanche_structured_coordination_partial_publication", { cause: error })
      }
    },
  }
}

async function withTempRoot(runTest: () => Promise<void>) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-agent-conversation-coordination-"))
  const previousRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = workspaceRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    await runTest()
  } finally {
    if (previousRoot === undefined) {
      delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    } else {
      process.env.CODEVALANCHE_WORKSPACE_ROOT = previousRoot
    }
    if (previousGitInit === undefined) {
      delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    } else {
      process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
}
