// FIRST: this suite resolves real tenant-bound workspace paths and writes ledgers.
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  countCodevalancheConversationTurnJournalVerifications,
  createServerConversationTurnLedger,
  readExistingServerConversationTurnLedgerSnapshotVersioned,
} from "../../lib/codevalanche/workspace/conversationTurnLedger.ts"
import {
  buildCodevalancheConversationTurnHashes,
  hashCodevalancheConversationTurnValue,
} from "../../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import { resolveCodevalancheConversationTurnContextOsRoot } from "../../lib/codevalanche/workspace/conversationTurnLedgerAgentLoopIntegration.ts"
import { appendWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import {
  createCodevalancheVersionedMemo,
  estimateCodevalancheMemoValueBytes,
} from "../../lib/codevalanche/workspace/workspaceVersionedMemo.ts"

const BASE_MS = Date.parse("2026-09-01T00:00:00.000Z")
const at = (index: number) => new Date(BASE_MS + index * 60_000).toISOString()

type Workspace = Awaited<ReturnType<typeof createCodevalancheWorkspace>>

test("the turn journal is verified once per content, and a journal that does not verify is never kept", async () => {
  await withFixture(async ({ workspace }) => {
    const conversationId = "journal-only"
    const identity = { tenantId: workspace.tenantId, workspaceId: workspace.id, conversationId }
    const rootDir = resolveCodevalancheConversationTurnContextOsRoot(process.env)!
    await acceptTurns({ workspace, conversationId, count: 6 })
    const start = countCodevalancheConversationTurnJournalVerifications()
    const first = readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity })
    const again = readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity })
    assert.equal(countCodevalancheConversationTurnJournalVerifications() - start, 1)
    assert.equal(again.snapshot, first.snapshot)
    assert.equal(again.version, first.version)
    assert.equal(first.snapshot?.acceptedTurns.length, 6)
    assert.ok(Object.isFrozen(first.snapshot) && Object.isFrozen(first.snapshot!.acceptedTurns[0]))

    await acceptTurns({ workspace, conversationId, count: 1, offset: 6 })
    const grown = readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity })
    assert.notEqual(grown.version, first.version)
    assert.equal(grown.snapshot?.acceptedTurns.length, 7)
    assert.equal(countCodevalancheConversationTurnJournalVerifications() - start, 2)

    // One byte of a verified journal changed in place, length kept: the digest
    // moves, the full verification runs, and it refuses -- on every read.
    const ledgerFile = createServerConversationTurnLedger({ rootDir, identity }).ledgerFile
    const bytes = await fs.readFile(ledgerFile)
    const index = bytes.indexOf(Buffer.from("Turn 2."))
    assert.ok(index > 0)
    bytes[index + 5] = "3".charCodeAt(0)
    await fs.writeFile(ledgerFile, bytes)
    assert.throws(() => readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity }))
    assert.throws(() => readExistingServerConversationTurnLedgerSnapshotVersioned({ rootDir, identity }))
    assert.equal(countCodevalancheConversationTurnJournalVerifications() - start, 2)
  })
})

test("the versioned memo is bounded by slots, cost and idle time, and drops a slot whose version moved", () => {
  let now = 0
  const armed: { callback: () => void; delayMs: number; cancelled: boolean }[] = []
  const memo = createCodevalancheVersionedMemo<string>({
    maxSlots: 2,
    maxCost: 100,
    maxValueCost: 300,
    idleMs: 1_000,
    now: () => now,
    schedule: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false }
      armed.push(timer)
      return () => { timer.cancelled = true }
    },
  })
  assert.equal(memo.set("a", "v1", "A1", 10), true)
  assert.equal(memo.get("a", "v1"), "A1")
  assert.equal(memo.get("a", "v2"), undefined, "another version is a miss")
  assert.equal(memo.get("a", "v1"), undefined, "and the old version is gone with it")

  memo.set("a", "v1", "A1", 10)
  memo.set("b", "v1", "B1", 10)
  memo.set("c", "v1", "C1", 10)
  assert.equal(memo.size, 2, "the slot count is a ceiling")
  assert.equal(memo.get("a", "v1"), undefined, "the least recently used went first")

  assert.equal(memo.set("big", "v1", "BIG", 250), true, "a value above the budget but under the ceiling is kept")
  assert.equal(memo.size, 1, "alone: every other slot was evicted for it")
  assert.equal(memo.get("big", "v1"), "BIG")
  assert.equal(memo.set("huge", "v1", "HUGE", 301), false, "above the ceiling it is not kept, and set says so")
  assert.equal(memo.get("huge", "v1"), undefined)
  memo.set("d", "v1", "D1", 95)
  assert.ok(memo.cost <= 100, "the next value evicts the oversize one")
  assert.equal(memo.get("big", "v1"), undefined)
  assert.equal(memo.get("d", "v1"), "D1")

  // Idle release without an access: one timer, due when the oldest slot expires.
  const live = armed.filter((timer) => !timer.cancelled)
  assert.equal(live.length, 1, "one timer while the memo holds something")
  now += 1_001
  live[0]!.callback()
  assert.equal(memo.size, 0, "the timer released the idle slot")
  assert.equal(memo.cost, 0)
  assert.equal(armed.length, 1, "an empty memo arms no timer")
})

test("the size estimate counts one-byte strings at one byte per character", () => {
  assert.equal(estimateCodevalancheMemoValueBytes("x".repeat(1_000)), 1_016)
  assert.equal(estimateCodevalancheMemoValueBytes("é".repeat(1_000)), 1_016, "Latin-1 is stored one-byte")
  assert.equal(estimateCodevalancheMemoValueBytes("ș".repeat(1_000)), 2_016, "anything else two-byte")
  const shared = { body: "x".repeat(100) }
  assert.equal(
    estimateCodevalancheMemoValueBytes([shared, shared]),
    16 + 2 * 8 + (24 + 8 + 116),
    "a shared reference is counted once",
  )
})

async function acceptTurns(input: { workspace: Workspace; conversationId: string; count: number; offset?: number }) {
  const rootDir = resolveCodevalancheConversationTurnContextOsRoot(process.env)
  assert.ok(rootDir, "the fixture sets the user-data directory the journal lives under")
  await fs.mkdir(rootDir, { recursive: true })
  const ledger = createServerConversationTurnLedger({
    rootDir,
    identity: { tenantId: input.workspace.tenantId, workspaceId: input.workspace.id, conversationId: input.conversationId },
  })
  await ledger.initialize()
  const start = input.offset ?? 0
  for (let turn = start; turn < start + input.count; turn += 1) {
    const reservation = await ledger.reserve({ driverRunId: `driver-${turn}`, turnKey: `turn-${turn}` })
    assert.equal(reservation.state, "reserved")
    if (reservation.state !== "reserved") return
    const userMessage = { id: `journal-user-${turn}`, body: `Turn ${turn}. Please edit the files.`, createdAt: at(20_000 + turn * 2) }
    const assistantMessage = { id: `journal-assistant-${turn}`, body: `Turn ${turn}. The files were edited.`, createdAt: at(20_001 + turn * 2) }
    const replayFacts = [{ kind: "context" as const, source: "workspace_context", content: `Context ${turn}`, contentHash: hashCodevalancheConversationTurnValue(`Context ${turn}`) }]
    await ledger.accept({
      handle: reservation.handle,
      runId: `journal-run-${turn}`,
      userMessage,
      assistantMessage,
      replayFacts,
      hashes: buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts }),
      executed: {
        providerId: "claude",
        selectedModelId: "claude:sonnet",
        executedModelId: "claude:sonnet",
        reasoningEffort: "high",
        requestedMode: "chat",
        resolvedMode: "chat",
        startedAt: userMessage.createdAt,
        completedAt: assistantMessage.createdAt,
        terminalStatus: "completed",
        fallbackUsed: false,
        responseContract: { status: "valid", invocationCount: 1, issue: null },
      },
    } as Parameters<typeof ledger.accept>[0])
  }
}

async function withFixture(run: (fixture: { workspace: Workspace; storeId: string }) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-spine-memo-"))
  const previous = {
    workspaceRoot: process.env.CODEVALANCHE_WORKSPACE_ROOT,
    gitInit: process.env.CODEVALANCHE_WORKSPACE_GIT_INIT,
    userDataRoot: process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR,
  }
  process.env.CODEVALANCHE_WORKSPACE_ROOT = path.join(root, "workspaces")
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = path.join(root, "user-data")
  await fs.mkdir(process.env.CODEVALANCHE_WORKSPACE_ROOT, { recursive: true })
  await fs.mkdir(process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, { recursive: true })
  try {
    const workspace = await createCodevalancheWorkspace({ name: "Spine memo", templateId: "general_code_project" })
    // One ordinary append publishes the message-store marker every thread's store hangs off.
    const bootstrap = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Bootstrap" })
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: bootstrap.id,
      messages: [{ id: "bootstrap-0", conversationId: bootstrap.id, role: "user", title: "You", body: "Hello.", createdAt: at(0) }],
    })
    const marker = JSON.parse(await fs.readFile(
      resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator/conversation-messages.json"),
      "utf8",
    )) as { storeId: string }
    await run({ workspace, storeId: marker.storeId })
  } finally {
    restore("CODEVALANCHE_WORKSPACE_ROOT", previous.workspaceRoot)
    restore("CODEVALANCHE_WORKSPACE_GIT_INIT", previous.gitInit)
    restore("CODEVALANCHE_DESKTOP_USER_DATA_DIR", previous.userDataRoot)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
