import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { isDeepStrictEqual } from "node:util"

import {
  appendWorkspaceConversationMessages,
  beginWorkspaceConversationMessageTurn,
  CodevalancheWorkspaceConversationMessageSchema,
  CodevalancheWorkspaceConversationMessageTurnConflictError,
  commitWorkspaceConversationMessageTurn,
  completeWorkspaceConversationMessageRuntimeProjection,
  listAllWorkspaceConversationMessages,
  listWorkspaceConversationMessages,
  removeWorkspaceConversationMessages,
  type CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
  type CodevalancheWorkspaceConversationMessageInput,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 / REL-02: the per-conversation store must keep the public behaviour of
// the single workspace ledger it replaces. These cases use only the public
// API, so they run unchanged against the pre-R14 implementation as well.

type Message = CodevalancheWorkspaceConversationMessage

async function withWorkspace<T>(run: (workspaceId: string, conversationIds: string[]) => Promise<T>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "r14-semantics-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 semantics", templateId: "general_code_project" })
      const first = await createWorkspaceConversation({ workspaceId: workspace.id, title: "First" })
      const second = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Second" })
      return run(workspace.id, [first.id, second.id])
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("turn CAS: a fence begins once, replays, and refuses a stale expected user", async () => {
  await withWorkspace(async (workspaceId, [conversationId]) => {
    const user = {
      id: "desktop-run-user:cas-1", conversationId, role: "user" as const, title: "You",
      body: "Fence body", createdAt: "2026-10-01T00:00:00.000Z", modelId: "codex:test", runId: "cas-1",
    }
    const started = await beginWorkspaceConversationMessageTurn({ workspaceId, conversationId, userMessage: user })
    assert.equal(started.state, "started")
    const replayed = await beginWorkspaceConversationMessageTurn({ workspaceId, conversationId, userMessage: user })
    assert.equal(replayed.state, "in_progress")
    assert.equal(replayed.userMessage?.body, "Fence body")
    await assert.rejects(
      beginWorkspaceConversationMessageTurn({ workspaceId, conversationId, userMessage: { ...user, body: "Edited fence" } }),
      CodevalancheWorkspaceConversationMessageTurnConflictError,
    )
    const missing = await beginWorkspaceConversationMessageTurn({
      workspaceId, conversationId, createIfMissing: false,
      userMessage: { ...user, id: "desktop-run-user:cas-absent", runId: "cas-absent" },
    })
    assert.equal(missing.state, "missing")
    await assert.rejects(
      beginWorkspaceConversationMessageTurn({ workspaceId, conversationId, userMessage: { ...user, runId: null } }),
      /requires a run id/,
    )
    const rows = await listWorkspaceConversationMessages({ workspaceId, conversationId })
    assert.deepEqual(rows.map((row) => row.id), ["desktop-run-user:cas-1"])
  })
})

test("turn CAS: a terminal commits once, replays identically, and refuses stale or different outcomes", async () => {
  await withWorkspace(async (workspaceId, [conversationId]) => {
    const user = {
      id: "desktop-run-user:cas-2", conversationId, role: "user" as const, title: "You",
      body: "Second fence", createdAt: "2026-10-01T00:00:00.000Z", modelId: "codex:test", runId: "cas-2",
    }
    const assistant = {
      id: "desktop-run-assistant:cas-2", conversationId, role: "assistant" as const, title: "Codex",
      body: "Terminal answer", createdAt: "2026-10-01T00:00:05.000Z", modelId: "codex:test", runId: "cas-2",
      runStatus: "completed" as const,
    }
    await beginWorkspaceConversationMessageTurn({ workspaceId, conversationId, userMessage: user })
    let beforeCommitCalls = 0
    const committed = await commitWorkspaceConversationMessageTurn({
      workspaceId, conversationId, expectedUserMessage: user, assistantMessage: assistant,
      beforeCommit: () => { beforeCommitCalls += 1 },
    })
    assert.equal(committed.state, "committed")
    assert.equal(beforeCommitCalls, 1)
    const replayed = await commitWorkspaceConversationMessageTurn({
      workspaceId, conversationId, expectedUserMessage: user, assistantMessage: assistant,
    })
    assert.equal(replayed.state, "replayed")
    assert.equal(replayed.assistantMessage.body, "Terminal answer")
    await assert.rejects(
      commitWorkspaceConversationMessageTurn({
        workspaceId, conversationId, expectedUserMessage: user, assistantMessage: { ...assistant, body: "Another outcome" },
      }),
      CodevalancheWorkspaceConversationMessageTurnConflictError,
    )
    await assert.rejects(
      commitWorkspaceConversationMessageTurn({
        workspaceId, conversationId, expectedUserMessage: { ...user, body: "Stale fence" }, assistantMessage: assistant,
      }),
      CodevalancheWorkspaceConversationMessageTurnConflictError,
    )
    await assert.rejects(
      commitWorkspaceConversationMessageTurn({
        workspaceId, conversationId,
        expectedUserMessage: { ...user, id: "desktop-run-user:cas-none", runId: "cas-none" },
        assistantMessage: { ...assistant, id: "desktop-run-assistant:cas-none", runId: "cas-none" },
      }),
      /fence is missing/,
    )
    await assert.rejects(
      commitWorkspaceConversationMessageTurn({
        workspaceId, conversationId, expectedUserMessage: user, assistantMessage: { ...assistant, runStatus: null },
      }),
      /must match a durable fence and carry a status/,
    )
    const terminal = await beginWorkspaceConversationMessageTurn({
      workspaceId, conversationId, userMessage: user, createIfMissing: false,
    })
    assert.equal(terminal.state, "terminal")
    assert.equal(terminal.assistantMessage?.body, "Terminal answer")
    const rows = await listWorkspaceConversationMessages({ workspaceId, conversationId })
    assert.deepEqual(rows.map((row) => row.id), ["desktop-run-user:cas-2", "desktop-run-assistant:cas-2"])
  })
})

// ---------------------------------------------------------------------------
// Differential: the storage rules of the pre-R14 ledger, copied verbatim from
// main 37f5bc5f6 (lib/codevalanche/workspace/workspaceConversationMessages.ts)
// as the reference. That ledger applied its retention -- and so this dedupe --
// twice per write (writeEntries, then buildDocument), over every conversation.
// ONE deliberate change since (experiment §9.2, see
// codevalanche-workspace-conversation-terminal-message-wins.test.mts): a
// canonical row whose projection was completed is no longer replaced by a later
// canonical copy without that receipt. The verbatim rule let the later body
// replace the final answer and inherit the receipt.

function referenceAdopt(existing: readonly Message[], incoming: readonly Message[]): Message[] {
  const merged: Message[] = [...existing]
  const appended: Message[] = []
  const adopted = new Set<number>()
  for (const message of incoming) {
    const runId = message.runId?.trim()
    if (message.role !== "user" || !runId || message.id !== `desktop-run-user:${runId}`) {
      appended.push(message)
      continue
    }
    const body = message.body.trim()
    let index = -1
    for (let candidate = merged.length - 1; candidate >= 0; candidate -= 1) {
      const row = merged[candidate]
      if (adopted.has(candidate)) continue
      if (row.role !== "user" || row.runId?.trim()) continue
      if ((row.conversationId ?? null) !== (message.conversationId ?? null)) continue
      if (row.body.trim() !== body) continue
      index = candidate
      break
    }
    if (index < 0) {
      appended.push(message)
      continue
    }
    adopted.add(index)
    merged[index] = { ...merged[index], runId }
  }
  return [...merged, ...appended]
}

function referenceCanonical(message: Message) {
  return Boolean(message.runId && message.id === `desktop-run-${message.role}:${message.runId}`
    && message.runtimeProvenance?.v === 1 && message.runtimeProvenance.kind === "codevalanche_desktop_agent_run"
    && message.runtimeProvenance.runId === message.runId && message.runtimeProvenance.role === message.role)
}

const normalize = (value?: string | null) => value?.trim() || "default"

function referenceDedupe(entries: readonly Message[]): Message[] {
  const retained: Message[] = []
  for (const entry of entries) {
    const conversationId = normalize(entry.conversationId)
    const duplicateIndex = retained.findIndex((candidate) => {
      if (normalize(candidate.conversationId) !== conversationId) return false
      if (candidate.id === entry.id) return true
      return Boolean(candidate.runId && entry.runId && candidate.runId === entry.runId && candidate.role === entry.role)
    })
    if (duplicateIndex >= 0) {
      const duplicate = retained[duplicateIndex]
      if (referenceCanonical(duplicate) && !referenceCanonical(entry)) continue
      // §9.2: the completed (terminal) answer is kept over a later unfinished copy.
      if (referenceCanonical(duplicate) && referenceCanonical(entry)
        && duplicate.runtimeProvenance?.projectionCompleted === true && entry.runtimeProvenance?.projectionCompleted !== true) {
        continue
      }
      retained.splice(duplicateIndex, 1)
    }
    retained.push(entry)
  }
  return retained
}

function referenceStore(next: readonly Message[]) {
  const parsed = next.map((message) => CodevalancheWorkspaceConversationMessageSchema.parse(message))
  return referenceDedupe(referenceDedupe(parsed))
}

function withoutReceipt(message: Message): Message {
  if (message.runtimeProvenance?.projectionCompleted !== true) return message
  const { runId, role } = message.runtimeProvenance
  return { ...message, runtimeProvenance: { v: 1, kind: "codevalanche_desktop_agent_run", runId, role } }
}

function referenceRetained(persisted: readonly Message[], appended: readonly Message[]) {
  const unmatched = [...appended]
  return persisted.filter((row) => {
    const index = unmatched.findIndex((candidate) => isDeepStrictEqual(withoutReceipt(row), withoutReceipt(candidate)))
    if (index < 0) return false
    unmatched.splice(index, 1)
    return true
  })
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const strip = (rows: readonly Message[]) => JSON.parse(JSON.stringify(rows)) as Message[]
const byCreatedAt = (rows: readonly Message[]) => [...rows].sort((left, right) => left.createdAt.localeCompare(right.createdAt))

for (const seed of [1403, 20261004, 77, 5, 9001, 31337]) {
  test(`differential: random appends, adoptions, removals and receipts match the pre-R14 ledger (seed ${seed})`, async () => {
    await withWorkspace(async (workspaceId, conversationIds) => {
      const random = mulberry32(seed)
      const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]
      const runs = ["r1", "r2", "r3", "r4"]
      const bodies = ["hello", " hello ", "again", "continue", "x y"]
      const times = ["2026-10-01T00:00:00.000Z", "2026-10-01T00:00:01.000Z", "2026-10-01T00:00:02.000Z"]
      let ledger: Message[] = []
      for (let step = 0; step < 120; step += 1) {
        const conversationId = pick(conversationIds)
        const operation = random()
        if (operation < 0.72) {
          const trustRuntimeProvenance = random() < 0.5
          const trustPersistedRunStatus = random() < 0.3
          const input: CodevalancheWorkspaceConversationMessageInput[] = Array.from({ length: 1 + Math.floor(random() * 3) }, () => {
            const kind = random()
            const runId = pick(runs)
            const base = { conversationId, title: "T", body: pick(bodies), createdAt: pick(times), modelId: "m" }
            if (kind < 0.3) return { ...base, id: `desktop-user-${pick(["a", "b", "c"])}`, role: "user" as const }
            if (kind < 0.55) return { ...base, id: `desktop-run-user:${runId}`, role: "user" as const, runId }
            if (kind < 0.8) {
              return { ...base, id: `desktop-run-assistant:${runId}`, role: "assistant" as const, runId, runStatus: "completed" as const }
            }
            return { ...base, id: `plain-${pick(["p", "q"])}`, role: pick(["user", "assistant"] as const), runId: random() < 0.5 ? runId : null }
          })
          // The append's own normalization, unchanged by R14.
          const parsed = input.map((message) => CodevalancheWorkspaceConversationMessageSchema.parse({
            ...message, conversationId, originConversationId: null,
            runStatus: trustPersistedRunStatus ? message.runStatus : undefined,
            hasRuntimeGeneratedNormalSuccessReceipt: trustPersistedRunStatus ? message.hasRuntimeGeneratedNormalSuccessReceipt : undefined,
            runtimeProvenance: trustRuntimeProvenance && typeof message.runId === "string" && message.id === `desktop-run-${message.role}:${message.runId}`
              ? { v: 1, kind: "codevalanche_desktop_agent_run", runId: message.runId, role: message.role } : undefined,
          })).filter((message) => message.body.trim().length > 0)
          ledger = referenceStore(referenceAdopt(ledger, parsed))
          const expected = referenceRetained(ledger, parsed)
          const actual = await appendWorkspaceConversationMessages({
            workspaceId, conversationId, messages: input, trustRuntimeProvenance, trustPersistedRunStatus,
          })
          assert.deepEqual(strip(actual), strip(expected), `step ${step}: append result`)
        } else if (operation < 0.86) {
          const runId = pick(runs)
          let expectedRemoved = 0
          const remaining = ledger.filter((row) => !(normalize(row.conversationId) === conversationId && row.runId === runId))
          expectedRemoved = ledger.length - remaining.length
          ledger = referenceStore(remaining)
          const { removedCount } = await removeWorkspaceConversationMessages({ workspaceId, conversationId, runId })
          assert.equal(removedCount, expectedRemoved, `step ${step}: removed count`)
        } else {
          const runId = pick(runs)
          let completed = false
          ledger = referenceStore(ledger.map((row) => {
            if (normalize(row.conversationId) !== conversationId || row.id !== `desktop-run-assistant:${runId}`
              || row.role !== "assistant" || row.runId !== runId || !referenceCanonical(row)) return row
            completed = true
            if (row.runtimeProvenance?.projectionCompleted === true) return row
            return { ...row, runtimeProvenance: { v: 1, kind: "codevalanche_desktop_agent_run", runId, role: "assistant", projectionCompleted: true } }
          }))
          assert.equal(
            await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId, runId }),
            completed,
            `step ${step}: projection receipt`,
          )
        }
        // The ledger re-read its rows from disk on every write: JSON, then the schema.
        ledger = ledger.map((row) => CodevalancheWorkspaceConversationMessageSchema.parse(JSON.parse(JSON.stringify(row))))
        for (const id of conversationIds) {
          const expectedRows = ledger.filter((row) => normalize(row.conversationId) === id)
          assert.deepEqual(
            strip(await listWorkspaceConversationMessages({ workspaceId, conversationId: id })),
            strip(byCreatedAt(expectedRows)),
            `step ${step}: transcript of ${id}`,
          )
        }
        const all = await listAllWorkspaceConversationMessages({ workspaceId })
        for (const id of conversationIds) {
          assert.deepEqual(
            strip(all.filter((row) => row.conversationId === id)),
            strip(ledger.filter((row) => normalize(row.conversationId) === id)),
            `step ${step}: storage order of ${id}`,
          )
        }
      }
    })
  })
}
