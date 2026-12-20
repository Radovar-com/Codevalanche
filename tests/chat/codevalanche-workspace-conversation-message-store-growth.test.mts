import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  appendWorkspaceConversationMessages,
  CodevalancheWorkspaceConversationMessageSchema,
  listAllWorkspaceConversationMessages,
  listWorkspaceConversationMessages,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversationMessageStore } from "../../lib/codevalanche/workspace/workspaceConversationMessageStore.ts"
import { createWorkspaceConversation, normalizeConversationId } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 read cost: a growth test per claim. Counters are files read under the
// store directory (deterministic); milliseconds are a loose second check.
// Only pre-existing exports are used so the same file measures the code
// before the fix.

async function withWorkspace<T>(run: (input: { workspaceId: string; root: string; storeRoot: string }) => Promise<T>) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r14-growth-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(temp, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(temp, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 growth", templateId: "general_code_project" })
      const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator/conversation-messages-v2")
      return run({ workspaceId: workspace.id, root: workspace.rootDir, storeRoot })
    })
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
}

/** Forgets every in-process transcript cache so the next read is cold. */
function forgetReadCaches() {
  const cell = globalThis as Record<string, unknown>
  for (const key of ["__codevalancheConversationMessageReadCache", "__codevalancheConversationMessageReadCacheV2"]) {
    (cell[key] as { clear?: () => void } | undefined)?.clear?.()
  }
}

type ReadKind = "head" | "replay" | "checkpoint" | "index" | "other"

function readKind(relative: string): ReadKind {
  const parts = relative.split(path.sep)
  if (parts.at(-1) === "HEAD.json") return "head"
  if (parts.includes("commits") || parts.includes("pages")) return "replay"
  if (parts.includes("checkpoints") || parts.includes("segments")) return "checkpoint"
  if (parts.includes("index")) return "index"
  return "other"
}

/** Files read under the store directory while `run` executes, by kind. */
async function countStoreReads<T>(storeRoot: string, run: () => Promise<T>) {
  const original = fs.readFile
  const prefix = `${path.resolve(storeRoot)}${path.sep}`
  const reads: string[] = []
  ;(fs as { readFile: unknown }).readFile = (file: unknown, ...rest: unknown[]) => {
    const resolved = path.resolve(String(file))
    if (resolved.startsWith(prefix)) reads.push(resolved.slice(prefix.length))
    return (original as (...input: unknown[]) => unknown)(file, ...rest)
  }
  const started = performance.now()
  try {
    const value = await run()
    const byKind: Record<ReadKind, number> = { head: 0, replay: 0, checkpoint: 0, index: 0, other: 0 }
    for (const read of reads) byKind[readKind(read)] += 1
    return { value, files: reads.length, byKind, ms: Math.round(performance.now() - started) }
  } finally {
    ;(fs as { readFile: unknown }).readFile = original
  }
}

const message = (conversationId: string, index: number) => ({
  id: `m-${index}`, conversationId, role: index % 2 ? "assistant" as const : "user" as const, title: "You",
  body: `body ${index} lorem ipsum`, createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(),
})

test("a cold open reads a bounded number of files however long the conversation grows", async () => {
  await withWorkspace(async ({ workspaceId, storeRoot }) => {
    const conversationId = (await createWorkspaceConversation({ workspaceId, title: "Growth" })).id
    const samples: Array<{ appends: number; files: number; byKind: Record<ReadKind, number>; ms: number; warmFiles: number }> = []
    let appended = 0
    // One revision per append; both sizes sit one revision short of a multiple
    // of 32, the worst case for any 32-revision checkpoint interval.
    for (const target of [95, 415]) {
      for (; appended < target; appended += 1) {
        await appendWorkspaceConversationMessages({ workspaceId, conversationId, messages: [message(conversationId, appended)] })
      }
      forgetReadCaches()
      const cold = await countStoreReads(storeRoot, () => listWorkspaceConversationMessages({ workspaceId, conversationId }))
      assert.deepEqual(cold.value.map((row) => row.id), Array.from({ length: target }, (_, index) => `m-${index}`))
      const warm = await countStoreReads(storeRoot, () => listWorkspaceConversationMessages({ workspaceId, conversationId }))
      assert.equal(warm.value.length, target)
      samples.push({ appends: target, files: cold.files, byKind: cold.byKind, ms: cold.ms, warmFiles: warm.files })
    }
    const [short, long] = samples
    const report = JSON.stringify(samples)
    console.log(`[r14-growth] cold open ${report}`)
    // 320 more revisions may add only the checkpoint segments their rows fill.
    assert.ok(long.files <= short.files + 4, `cold files grew with history: ${report}`)
    assert.ok(long.files <= 80, `cold open of ${long.appends} revisions read ${long.files} files: ${report}`)
    assert.equal(long.byKind.head, 1, report)
    assert.equal(long.byKind.index, 0, report)
    assert.equal(long.warmFiles, 1, `a warm read is one HEAD read: ${report}`)
    // Measured on the reference system: 450 ms before checkpoints, 35 ms after.
    assert.ok(long.ms < 250, `cold open took ${long.ms} ms: ${report}`)
  })
})

async function seedConversations(input: { workspaceId: string; root: string; count: number; rowsEach: number }) {
  // The first append migrates the workspace and names the store generation.
  const first = (await createWorkspaceConversation({ workspaceId: input.workspaceId, title: "First" })).id
  await appendWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId: first, messages: [message(first, 0)] })
  const marker = JSON.parse(await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(
    input.root, ".creator/conversation-messages.json",
  ), "utf8")) as { storeId: string }
  for (let index = 1; index < input.count; index += 1) {
    const conversationId = `seed-${index}`
    await createWorkspaceConversationMessageStore({
      workspaceRoot: input.root, workspaceId: input.workspaceId, conversationId, storeId: marker.storeId,
      parseMessage: (value) => CodevalancheWorkspaceConversationMessageSchema.parse(value), normalizeConversationId,
    }).seed(Array.from({ length: input.rowsEach }, (_, row) => CodevalancheWorkspaceConversationMessageSchema.parse(message(conversationId, row))))
  }
}

test("listAll over more conversations than the old 256-entry cache does not replay them again", async () => {
  await withWorkspace(async ({ workspaceId, root, storeRoot }) => {
    const count = 300
    await seedConversations({ workspaceId, root, count, rowsEach: 1 })
    forgetReadCaches()
    const passes = []
    for (let pass = 0; pass < 3; pass += 1) {
      const read = await countStoreReads(storeRoot, () => listAllWorkspaceConversationMessages({ workspaceId }))
      assert.equal(read.value.length, count)
      passes.push({ byKind: read.byKind, ms: read.ms })
    }
    const report = JSON.stringify(passes)
    console.log(`[r14-growth] listAll ${count} conversations ${report}`)
    for (const later of passes.slice(1)) {
      assert.equal(later.byKind.replay + later.byKind.checkpoint, 0, `a repeated pass replayed conversations: ${report}`)
      assert.equal(later.byKind.head, count, `one HEAD read per conversation: ${report}`)
      // Measured on the reference system: 633-760 ms before, about 165 ms after.
      assert.ok(later.ms < 450, `a repeated pass took ${later.ms} ms: ${report}`)
    }
  })
})

test("a warm listAll reads each conversation's HEAD exactly once and nothing else", async () => {
  await withWorkspace(async ({ workspaceId, root, storeRoot }) => {
    const count = 12
    await seedConversations({ workspaceId, root, count, rowsEach: 20 })
    await listAllWorkspaceConversationMessages({ workspaceId })
    const warm = await countStoreReads(storeRoot, () => listAllWorkspaceConversationMessages({ workspaceId }))
    assert.equal(warm.value.length, 1 + (count - 1) * 20)
    assert.deepEqual(warm.byKind, { head: count, replay: 0, checkpoint: 0, index: 0, other: 0 }, JSON.stringify(warm.byKind))
  })
})
