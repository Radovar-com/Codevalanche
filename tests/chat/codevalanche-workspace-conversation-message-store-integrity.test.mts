import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  planConversationMessageCheckpoint,
  withConversationMessageCheckpointPolicyForTest,
} from "../../lib/codevalanche/workspace/workspaceConversationMessageCheckpoint.ts"
import {
  createConversationMessageJournal,
  type ConversationMessageHead,
} from "../../lib/codevalanche/workspace/workspaceConversationMessageJournal.ts"
import { withConversationMessageReadCacheBudgetForTest } from "../../lib/codevalanche/workspace/workspaceConversationMessageReadState.ts"
import {
  appendWorkspaceConversationMessages,
  CodevalancheWorkspaceConversationMessageSchema,
  listWorkspaceConversationMessages,
  type CodevalancheWorkspaceConversationMessageInput,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation, normalizeConversationId } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 integrity: an optimized read never returns rows the canonical journal
// would refuse, and the read cache budget counts everything a cached row
// keeps. Only pre-existing exports are used, so this file measures the code
// before the fix too. Every fault below is injected into a test workspace.

type Workspace = { workspaceId: string; root: string; conversationId: string }

async function withWorkspace<T>(run: (workspace: Workspace) => Promise<T>) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r14-integrity-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(temp, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(temp, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 integrity", templateId: "general_code_project" })
      const conversation = await createWorkspaceConversation({ workspaceId: workspace.id, title: "Integrity" })
      return run({ workspaceId: workspace.id, root: workspace.rootDir, conversationId: conversation.id })
    })
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
}

function forgetReadCaches() {
  const cell = globalThis as Record<string, unknown>
  for (const key of ["__codevalancheConversationMessageReadCache", "__codevalancheConversationMessageReadCacheV2"]) {
    (cell[key] as { clear?: () => void } | undefined)?.clear?.()
  }
}

const message = (conversationId: string, id: string, extra: Partial<CodevalancheWorkspaceConversationMessageInput> = {}) =>
  CodevalancheWorkspaceConversationMessageSchema.parse({
    id, conversationId, role: "assistant", title: "Assistant", body: `body of ${id}`, createdAt: "2026-10-04T00:00:00.000Z", ...extra,
  })

async function append(workspace: Workspace, ...messages: CodevalancheWorkspaceConversationMessageInput[]) {
  await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: workspace.conversationId, messages })
}

const list = (workspace: Workspace) =>
  listWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: workspace.conversationId })

async function journalOf(workspace: Workspace) {
  const marker = JSON.parse(await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(
    workspace.root, ".creator/conversation-messages.json",
  ), "utf8")) as { storeId: string }
  const context = {
    workspaceRoot: workspace.root, workspaceId: workspace.workspaceId, conversationId: workspace.conversationId,
    storeId: marker.storeId, parseMessage: (value: unknown) => CodevalancheWorkspaceConversationMessageSchema.parse(value),
    normalizeConversationId,
  }
  const journal = createConversationMessageJournal(context)
  return { context: { ...context, journal }, journal, fresh: () => createConversationMessageJournal(context) }
}

/** The message a full replay of every committed revision refuses `head` with. */
async function fullReplayRefusal(fresh: () => ReturnType<typeof createConversationMessageJournal>, head: ConversationMessageHead) {
  try {
    await fresh().replay(head)
  } catch (error) {
    return (error as Error).message
  }
  return null
}

async function writeFiles(files: ReadonlyArray<{ path: string; value: unknown }>) {
  for (const file of files) {
    await fs.mkdir(path.dirname(file.path), { recursive: true })
    await fs.writeFile(file.path, JSON.stringify(file.value))
  }
}

test("H2: a checkpoint at HEAD whose batch is not the canonical commit is refused exactly as a full replay refuses it", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 2 }, () => withWorkspace(async (workspace) => {
    await append(workspace, message(workspace.conversationId, "canonical-a"))
    const { context, journal, fresh } = await journalOf(workspace)
    const first = await journal.readHead()
    assert.ok(first && first.revision === 1 && !first.checkpoint)
    await append(workspace, message(workspace.conversationId, "canonical-b"))
    const headPath = journal.resolve("HEAD.json")
    const canonicalBytes = await fs.readFile(headPath)
    const canonical = JSON.parse(canonicalBytes.toString("utf8")) as ConversationMessageHead
    assert.equal(canonical.checkpoint?.revision, 2, "control: the canonical checkpoint sits at HEAD")
    assert.deepEqual((await list(workspace)).map((row) => row.id), ["canonical-a", "canonical-b"], "control: canonical read")

    // Another batch at revision 2, planned by the production planner and never
    // committed: commits/2.json still names the canonical batch.
    const ghost = journal.allocate(first)
    const ghostRow = message(workspace.conversationId, "unpublished-checkpoint-row")
    const planned = planConversationMessageCheckpoint(context, {
      revision: ghost.revision, batchId: ghost.batchId, base: [],
      rows: new Map([[ghostRow.id, { message: ghostRow, order: ghost.pointerAt(0) }]]),
    })
    await writeFiles(planned.writes)
    const injected: ConversationMessageHead = { ...ghost.head, checkpoint: planned.ref }
    await fs.writeFile(headPath, JSON.stringify(injected))
    try {
      const refusal = await fullReplayRefusal(fresh, injected)
      assert.ok(refusal, "control: a full replay refuses this HEAD")
      // Warm (the canonical state is cached) and cold reads alike.
      for (const pass of ["warm", "cold"]) {
        if (pass === "cold") forgetReadCaches()
        await assert.rejects(list(workspace), (error: Error) => error.message === refusal, `${pass} read refuses as a full replay does`)
      }
    } finally {
      await fs.writeFile(headPath, canonicalBytes)
    }
    forgetReadCaches()
    assert.deepEqual((await list(workspace)).map((row) => row.id), ["canonical-a", "canonical-b"], "the canonical checkpoint still reads")
  }))
})

test("H2: a checkpoint whose revision's canonical commit names another batch is refused, even with a tail after it", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 2 }, () => withWorkspace(async (workspace) => {
    for (const id of ["m-1", "m-2", "m-3"]) await append(workspace, message(workspace.conversationId, id))
    const { journal, fresh } = await journalOf(workspace)
    const head = await journal.readHead()
    assert.ok(head && head.revision === 3 && head.checkpoint?.revision === 2 && head.tailOperations === 1, JSON.stringify(head))
    forgetReadCaches()
    assert.deepEqual((await list(workspace)).map((row) => row.id), ["m-1", "m-2", "m-3"], "control: checkpoint plus tail")

    // The commit descriptor at the checkpoint's revision now names a batch
    // that is neither the checkpoint's nor the one revision 3 links to.
    const commitPath = journal.resolve("commits/2.json")
    const commitBytes = await fs.readFile(commitPath)
    await fs.writeFile(commitPath, JSON.stringify({ ...JSON.parse(commitBytes.toString("utf8")), batchId: randomUUID() }))
    try {
      const refusal = await fullReplayRefusal(fresh, head)
      assert.ok(refusal, "control: a full replay refuses this chain")
      forgetReadCaches()
      await assert.rejects(list(workspace), (error: Error) => error.message === refusal, "a cold read refuses as a full replay does")
    } finally {
      await fs.writeFile(commitPath, commitBytes)
    }
    forgetReadCaches()
    assert.deepEqual((await list(workspace)).map((row) => row.id), ["m-1", "m-2", "m-3"])
  }))
})

/** Store files other than HEAD read while `run` executes. */
async function countRowReads<T>(storeRoot: string, run: () => Promise<T>) {
  const original = fs.readFile
  const prefix = `${path.resolve(storeRoot)}${path.sep}`
  let reads = 0
  ;(fs as { readFile: unknown }).readFile = (file: unknown, ...rest: unknown[]) => {
    const resolved = path.resolve(String(file))
    if (resolved.startsWith(prefix) && path.basename(resolved) !== "HEAD.json") reads += 1
    return (original as (...input: unknown[]) => unknown)(file, ...rest)
  }
  try {
    return { value: await run(), reads }
  } finally {
    ;(fs as { readFile: unknown }).readFile = original
  }
}

test("H3: the read cache budget counts a cached row's unbounded metadata, not just its body and title", async () => {
  await withWorkspace(async (workspace) => {
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.root, ".creator/conversation-messages-v2")
    const second = await createWorkspaceConversation({ workspaceId: workspace.workspaceId, title: "Long run ids" })
    const shortRuns = workspace
    const longRuns = { ...workspace, conversationId: second.id }
    // Two rows each, tiny bodies and titles; schema-valid run ids of 32,776 code units in one conversation.
    for (const [target, runId] of [[shortRuns, (id: string) => `run-${id}`], [longRuns, (id: string) => `false-${id}-${"r".repeat(32_768)}`]] as const) {
      await append(target, ...["a", "b"].map((id) => message(target.conversationId, `row-${id}`, { title: "x", body: "x", runId: runId(id) })))
    }
    const runIdBytes = 2 * (await list(longRuns)).reduce((total, row) => total + (row.runId?.length ?? 0), 0)
    assert.equal(runIdBytes, 131_104)

    await withConversationMessageReadCacheBudgetForTest(16_000, async () => {
      const passes: Record<string, number[]> = {}
      for (const [label, target] of [["short", shortRuns], ["long", longRuns]] as const) {
        passes[label] = []
        for (let pass = 0; pass < 2; pass += 1) {
          const read = await countRowReads(storeRoot, () => list(target))
          assert.equal(read.value.length, 2)
          passes[label].push(read.reads)
        }
      }
      const report = JSON.stringify({ budget: 16_000, runIdBytes, passes })
      assert.ok(passes.short[0] > 0 && passes.long[0] > 0, `first reads are cold: ${report}`)
      assert.equal(passes.short[1], 0, `control: rows within the budget stay cached: ${report}`)
      assert.ok(passes.long[1] > 0, `rows whose run ids alone exceed the budget are not kept: ${report}`)
    })
  })
})
