import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { withWorkspaceAtomicWriteTestObserver } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { planConversationMessageCheckpoint, withConversationMessageCheckpointPolicyForTest } from "../../lib/codevalanche/workspace/workspaceConversationMessageCheckpoint.ts"
import {
  conversationMessageStoreDirectory,
  conversationMessageStoreKey,
  createConversationMessageJournal,
  type ConversationMessageHead,
} from "../../lib/codevalanche/workspace/workspaceConversationMessageJournal.ts"
import {
  appendWorkspaceConversationMessages,
  CodevalancheWorkspaceConversationMessageSchema,
  completeWorkspaceConversationMessageRuntimeProjection,
  listAllWorkspaceConversationMessages,
  listAllWorkspaceConversationMessagesVersioned,
  listWorkspaceConversationMessages,
  readWorkspaceConversationMessagesVersion,
  removeWorkspaceConversationMessages,
  type CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
  type CodevalancheWorkspaceConversationMessageInput,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { withConversationMessageReadCacheBudgetForTest } from "../../lib/codevalanche/workspace/workspaceConversationMessageReadState.ts"
import { createWorkspaceConversation, normalizeConversationId } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 checkpoints: written before the HEAD that names them, never trusted
// unverified, never written by a read, and always equal to a full replay.

test("the checkpoint encodes rows using the journal row contract", async () => {
  const identity = { workspaceId: "workspace-fixture", conversationId: "conversation-fixture" }
  const batchId = "00000000-0000-4000-8000-000000000001"
  const context = {
    ...identity,
    parseMessage: (value: unknown) => CodevalancheWorkspaceConversationMessageSchema.parse(value),
    normalizeConversationId,
  }
  const journal = createConversationMessageJournal({
    ...context,
    storeId: conversationMessageStoreKey("checkpoint-plan-fixture"),
    workspaceRoot: os.tmpdir(),
  })
  const row = {
    message: context.parseMessage(message(identity.conversationId, "m1")),
    order: { revision: 1, batchId, page: 0, offset: 0 },
  }
  const { ref, writes } = planConversationMessageCheckpoint(
    { ...context, journal },
    { revision: 1, batchId, rows: new Map([[row.message.id, row]]), base: [] },
  )
  const [segment, manifest] = writes
  assert.deepEqual((segment!.value as { rows: unknown }).rows, [row])
  assert.equal(ref.sha256, createHash("sha256").update(JSON.stringify(manifest!.value)).digest("hex"))

  const source = await fs.readFile(new URL("../../lib/codevalanche/workspace/workspaceConversationMessageCheckpoint.ts", import.meta.url), "utf8")
  assert.match(source, /type Row = ConversationMessageStoredRow\b/)
  assert.match(source, /type Entry = \{ value: Row; json: string \}/)
})

type Message = CodevalancheWorkspaceConversationMessage
type Workspace = { workspaceId: string; root: string; conversationIds: string[] }

async function withWorkspace<T>(run: (workspace: Workspace) => Promise<T>) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r14-checkpoint-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(temp, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(temp, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 checkpoint", templateId: "general_code_project" })
      const conversationIds: string[] = []
      for (const title of ["A", "B"]) conversationIds.push((await createWorkspaceConversation({ workspaceId: workspace.id, title })).id)
      return run({ workspaceId: workspace.id, root: workspace.rootDir, conversationIds })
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

const message = (conversationId: string, id: string, extra: Partial<CodevalancheWorkspaceConversationMessageInput> = {}) => ({
  id, conversationId, role: "user" as const, title: "You", body: `body of ${id}`, createdAt: "2026-10-04T00:00:00.000Z", ...extra,
})

async function storeOf(workspace: Workspace, conversationId: string) {
  const marker = JSON.parse(await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(
    workspace.root, ".creator/conversation-messages.json",
  ), "utf8")) as { storeId: string }
  const directory = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.root, conversationMessageStoreDirectory(marker.storeId, conversationId))
  const journal = createConversationMessageJournal({
    workspaceRoot: workspace.root, workspaceId: workspace.workspaceId, conversationId, storeId: marker.storeId,
    parseMessage: (value) => CodevalancheWorkspaceConversationMessageSchema.parse(value), normalizeConversationId,
  })
  return {
    directory,
    head: async () => JSON.parse(await fs.readFile(path.join(directory, "HEAD.json"), "utf8")) as ConversationMessageHead,
    /** Every committed revision applied from the first: the reference a checkpoint must equal. */
    fullReplay: async () => {
      const head = await journal.readHead()
      if (!head || head.revision === 0) return []
      return [...(await journal.replay(head)).values()].map((row) => row.message)
    },
    files: async (kind: "checkpoints" | "segments") => {
      try {
        return (await fs.readdir(path.join(directory, kind))).sort()
      } catch {
        return []
      }
    },
  }
}

/** Store files read, by kind, while `run` executes. */
async function countReads<T>(directory: string, run: () => Promise<T>) {
  const original = fs.readFile
  const prefix = `${path.resolve(directory)}${path.sep}`
  const kinds = { head: 0, replay: 0, checkpoint: 0 }
  ;(fs as { readFile: unknown }).readFile = (file: unknown, ...rest: unknown[]) => {
    const resolved = path.resolve(String(file))
    if (resolved.startsWith(prefix)) {
      const relative = resolved.slice(prefix.length)
      if (path.basename(relative) === "HEAD.json") kinds.head += 1
      else if (/(^|[\\/])(commits|pages)[\\/]/u.test(relative)) kinds.replay += 1
      else if (/(^|[\\/])(checkpoints|segments)[\\/]/u.test(relative)) kinds.checkpoint += 1
    }
    return (original as (...input: unknown[]) => unknown)(file, ...rest)
  }
  try {
    return { value: await run(), kinds }
  } finally {
    ;(fs as { readFile: unknown }).readFile = original
  }
}

const ids = (rows: readonly Message[]) => rows.map((row) => row.id)
const strip = (rows: readonly Message[]) => JSON.parse(JSON.stringify(rows)) as Message[]

async function coldRows(workspace: Workspace, conversationId: string, directory: string) {
  forgetReadCaches()
  const read = await countReads(directory, async () => (await listAllWorkspaceConversationMessages({ workspaceId: workspace.workspaceId }))
    .filter((row) => row.conversationId === conversationId))
  return { rows: read.value, kinds: read.kinds }
}

const isCheckpointFile = (file: string) => /[\\/](checkpoints|segments)[\\/]/u.test(file)

test("a crash before or while the checkpoint is written leaves HEAD and history as they were; the retry writes it", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 4, segmentRows: 2 }, () => withWorkspace(async (workspace) => {
    const [a] = workspace.conversationIds
    for (const id of ["m-1", "m-2", "m-3"]) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, id)] })
    }
    const store = await storeOf(workspace, a)
    const headBefore = await fs.readFile(path.join(store.directory, "HEAD.json"))
    // Revision 4 is due a checkpoint; its first checkpoint file refuses to land.
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: written }) => {
      if (isCheckpointFile(written)) throw new Error("injected_checkpoint_crash")
    }, () => appendWorkspaceConversationMessages({
      workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, "ghost")],
    }), "before"), /injected_checkpoint_crash/)
    assert.ok((await fs.readFile(path.join(store.directory, "HEAD.json"))).equals(headBefore), "HEAD did not move")
    const afterCrash = await coldRows(workspace, a, store.directory)
    assert.deepEqual(ids(afterCrash.rows), ["m-1", "m-2", "m-3"])
    assert.equal(afterCrash.kinds.checkpoint, 0, "no checkpoint is named by HEAD")

    await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, "m-4")] })
    const head = await store.head()
    assert.equal(head.checkpoint?.revision, 4)
    assert.equal(head.tailOperations, 0)
    const cold = await coldRows(workspace, a, store.directory)
    assert.deepEqual(ids(cold.rows), ["m-1", "m-2", "m-3", "m-4"])
    assert.deepEqual(strip(cold.rows), strip(await store.fullReplay()))
    assert.equal(cold.kinds.replay, 1, "the checkpoint is at HEAD: its canonical commit descriptor is read, no revision is replayed")
    assert.ok(cold.kinds.checkpoint >= 3, "manifest and two segments")
  }))
})

test("a checkpoint written by a commit that crashed before HEAD is never read, and the reused revision writes its own", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 4, segmentRows: 2 }, () => withWorkspace(async (workspace) => {
    const [a] = workspace.conversationIds
    for (const id of ["m-1", "m-2", "m-3"]) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, id)] })
    }
    const store = await storeOf(workspace, a)
    const landed: string[] = []
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: written }) => {
      if (path.basename(written) === "HEAD.json") throw new Error("injected_head_crash")
      if (isCheckpointFile(written)) landed.push(written)
    }, () => appendWorkspaceConversationMessages({
      workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, "ghost")],
    }), "before"), /injected_head_crash/)
    assert.ok(landed.some((file) => file.includes(`${path.sep}checkpoints${path.sep}`)), "the checkpoint was written before HEAD")
    const orphan = await store.files("checkpoints")
    assert.equal(orphan.length, 1)
    assert.equal((await store.head()).checkpoint, undefined)
    const afterCrash = await coldRows(workspace, a, store.directory)
    assert.deepEqual(ids(afterCrash.rows), ["m-1", "m-2", "m-3"])
    assert.equal(afterCrash.kinds.checkpoint, 0)

    // Revision 4 again, under a new batch, with its own checkpoint.
    await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, "m-4")] })
    const head = await store.head()
    assert.equal(head.revision, 4)
    assert.equal(head.checkpoint?.revision, 4)
    assert.equal(head.checkpoint?.batchId, head.batchId)
    assert.notEqual(`4-${head.checkpoint?.batchId}.json`, orphan[0])
    assert.equal((await store.files("checkpoints")).length, 2, "the orphan stays on disk, unread")
    const cold = await coldRows(workspace, a, store.directory)
    assert.deepEqual(ids(cold.rows), ["m-1", "m-2", "m-3", "m-4"])
    assert.ok(!JSON.stringify(cold.rows).includes("ghost"))
    assert.deepEqual(strip(cold.rows), strip(await store.fullReplay()))
  }))
})

test("a missing, truncated or altered checkpoint is never trusted: the read replays every revision and the writer rewrites it", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 4, segmentRows: 2 }, () => withWorkspace(async (workspace) => {
    const [a] = workspace.conversationIds
    for (let index = 1; index <= 10; index += 1) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, `m-${index}`)] })
    }
    const store = await storeOf(workspace, a)
    const head = await store.head()
    assert.equal(head.checkpoint?.revision, 8)
    const expected = strip(await store.fullReplay())
    const healthy = await coldRows(workspace, a, store.directory)
    assert.deepEqual(strip(healthy.rows), expected)
    assert.equal(healthy.kinds.replay, 5, "the checkpoint's canonical commit descriptor, then two tail revisions: commit and page each")

    const manifest = path.join(store.directory, "checkpoints", `${head.checkpoint!.revision}-${head.checkpoint!.batchId}.json`)
    const segmentFiles = (await store.files("segments")).map((name) => path.join(store.directory, "segments", name))
    const referenced = (JSON.parse(await fs.readFile(manifest, "utf8")) as { segments: Array<{ revision: number; batchId: string; index: number }> })
      .segments.map((segment) => path.join(store.directory, "segments", `${segment.revision}-${segment.batchId}-${segment.index}.json`))
    assert.ok(referenced.length >= 4 && referenced.every((file) => segmentFiles.includes(file)))
    const segment = referenced[1]
    const tamper: Array<[string, string, (bytes: Buffer) => Promise<void>]> = [
      ["manifest missing", manifest, async () => fs.rm(manifest)],
      ["segment missing", segment, async () => fs.rm(segment)],
      ["segment truncated", segment, async (bytes) => fs.writeFile(segment, bytes.subarray(0, Math.floor(bytes.length / 2)))],
      ["segment altered", segment, async (bytes) => fs.writeFile(segment, bytes.toString("utf8").replace(/body of m-\d+/u, "tampered body"))],
      ["manifest altered", manifest, async (bytes) => fs.writeFile(manifest, bytes.toString("utf8").replace(/"rows": (\d+)/u, (_, n) => `"rows": ${Number(n) + 1}`))],
    ]
    for (const [label, file, damage] of tamper) {
      const original = await fs.readFile(file)
      await damage(original)
      const fallback = await coldRows(workspace, a, store.directory)
      assert.deepEqual(strip(fallback.rows), expected, label)
      assert.equal(fallback.kinds.replay, 2 * head.revision, `${label}: every revision replayed`)
      assert.ok(!JSON.stringify(fallback.rows).includes("tampered"), label)
      await fs.writeFile(file, original)
      const restored = await coldRows(workspace, a, store.directory)
      assert.equal(restored.kinds.replay, 5, `${label}: the restored checkpoint verifies again`)
    }

    // A writer that met the broken checkpoint reuses none of its segments.
    await fs.writeFile(segment, "")
    await coldRows(workspace, a, store.directory)
    for (let index = 11; index <= 12; index += 1) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, `m-${index}`)] })
    }
    const healed = await store.head()
    assert.equal(healed.checkpoint?.revision, 12)
    const healedManifest = JSON.parse(await fs.readFile(path.join(store.directory, "checkpoints", `12-${healed.checkpoint!.batchId}.json`), "utf8")) as {
      segments: Array<{ revision: number }>
    }
    assert.ok(healedManifest.segments.every((ref) => ref.revision === 12), "every segment rewritten")
    const after = await coldRows(workspace, a, store.directory)
    assert.equal(after.kinds.replay, 1, "only the canonical commit descriptor at HEAD")
    assert.deepEqual(strip(after.rows), strip(await store.fullReplay()))
  }))
})

test("reads never write: cold, warm and listing reads leave every store file as it was", async () => {
  await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 3, segmentRows: 2 }, () => withWorkspace(async (workspace) => {
    const [a, b] = workspace.conversationIds
    for (let index = 0; index < 7; index += 1) {
      for (const conversationId of [a, b]) {
        await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId, messages: [message(conversationId, `m-${index}`)] })
      }
    }
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.root, ".creator/conversation-messages-v2")
    const snapshot = async () => {
      const files: string[] = []
      for (const entry of await fs.readdir(storeRoot, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const file = path.join(entry.parentPath, entry.name)
        files.push(`${file}:${createHash("sha256").update(await fs.readFile(file)).digest("hex")}`)
      }
      return files.sort()
    }
    const before = await snapshot()
    const writes: string[] = []
    await withWorkspaceAtomicWriteTestObserver(({ path: written }) => { writes.push(written) }, async () => {
      for (let pass = 0; pass < 2; pass += 1) {
        forgetReadCaches()
        await listWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a })
        await listWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a })
        await listAllWorkspaceConversationMessages({ workspaceId: workspace.workspaceId })
        await readWorkspaceConversationMessagesVersion({ workspaceId: workspace.workspaceId })
      }
    }, "before")
    assert.deepEqual(writes, [])
    assert.deepEqual(await snapshot(), before)
  }))
})

test("the workspace version moves with any commit and names exactly what listAll read", async () => {
  await withWorkspace(async (workspace) => {
    const [a, b] = workspace.conversationIds
    const { workspaceId } = workspace
    assert.equal(await readWorkspaceConversationMessagesVersion({ workspaceId }), "absent")
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [message(a, "a-1")] })
    const first = await readWorkspaceConversationMessagesVersion({ workspaceId })
    assert.equal(await readWorkspaceConversationMessagesVersion({ workspaceId }), first)
    assert.equal((await listAllWorkspaceConversationMessagesVersioned({ workspaceId })).version, first)
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: b, messages: [message(b, "b-1")] })
    const second = await readWorkspaceConversationMessagesVersion({ workspaceId })
    assert.notEqual(second, first)
    assert.equal(await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId, conversationId: a, runId: "none" }), false)
    const versioned = await listAllWorkspaceConversationMessagesVersioned({ workspaceId })
    assert.equal(versioned.version, await readWorkspaceConversationMessagesVersion({ workspaceId }))
    assert.deepEqual(versioned.messages.map((row) => row.id).sort(), ["a-1", "b-1"])
    const store = await storeOf(workspace, a)
    const read = await countReads(path.dirname(store.directory), () => readWorkspaceConversationMessagesVersion({ workspaceId }))
    assert.deepEqual(read.kinds, { head: 2, replay: 0, checkpoint: 0 }, "a version reads HEADs only")
  })
})

test("a HEAD written before checkpoints existed is read by a full replay and gets a checkpoint at its next commit", async () => {
  await withWorkspace(async (workspace) => {
    const [a] = workspace.conversationIds
    for (const id of ["m-1", "m-2", "m-3"]) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, id)] })
    }
    const store = await storeOf(workspace, a)
    const current = await store.head()
    assert.equal(current.checkpoint, undefined)
    assert.equal(current.tailOperations, 3)
    // The HEAD exactly as the store wrote it before checkpoints: no checkpoint, no tail count.
    const earlier = {
      format: current.format, v: current.v, workspaceId: current.workspaceId, conversationId: current.conversationId,
      revision: current.revision, batchId: current.batchId,
    }
    await fs.writeFile(path.join(store.directory, "HEAD.json"), `${JSON.stringify(earlier, null, 2)}\n`)
    const before = await coldRows(workspace, a, store.directory)
    assert.deepEqual(ids(before.rows), ["m-1", "m-2", "m-3"])
    assert.equal(before.kinds.replay, 6)

    await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: a, messages: [message(a, "m-4")] })
    const folded = await store.head()
    assert.equal(folded.checkpoint?.revision, 4, "an uncounted tail is folded at the next commit")
    assert.equal(folded.tailOperations, 0)
    const after = await coldRows(workspace, a, store.directory)
    assert.equal(after.kinds.replay, 1, "only the canonical commit descriptor at HEAD")
    assert.deepEqual(strip(after.rows), strip(await store.fullReplay()))
  })
})

test("a listing larger than the read cache keeps the part that fits instead of replaying every conversation each pass", async () => {
  await withWorkspace(async (workspace) => {
    const conversationIds = [...workspace.conversationIds]
    while (conversationIds.length < 8) {
      conversationIds.push((await createWorkspaceConversation({ workspaceId: workspace.workspaceId, title: `C${conversationIds.length}` })).id)
    }
    for (const conversationId of conversationIds) {
      await appendWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId, messages: [
        message(conversationId, "only", { body: "x".repeat(1_000) }),
      ] })
    }
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.root, ".creator/conversation-messages-v2")
    // Room for about half of these conversations.
    await withConversationMessageReadCacheBudgetForTest(13_200, async () => {
      const passes = []
      for (let pass = 0; pass < 4; pass += 1) {
        const read = await countReads(storeRoot, () => listAllWorkspaceConversationMessages({ workspaceId: workspace.workspaceId }))
        assert.equal(read.value.length, conversationIds.length)
        passes.push(read.kinds)
      }
      const report = JSON.stringify(passes)
      assert.equal(passes[0].replay, 2 * conversationIds.length, report)
      for (const later of passes.slice(1)) {
        assert.equal(later.head, conversationIds.length, report)
        assert.ok(later.replay > 0 && later.replay < 2 * conversationIds.length, `the cached part survives the walk: ${report}`)
        assert.equal(later.replay, passes[1].replay, `every pass replays the same remainder: ${report}`)
      }
      // A point read may evict anything; the next walk refills the room it leaves.
      await listWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId: conversationIds[0] })
      const after = await countReads(storeRoot, () => listAllWorkspaceConversationMessages({ workspaceId: workspace.workspaceId }))
      assert.ok(after.kinds.replay < 2 * conversationIds.length, report)
    })
  })
})

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

for (const seed of [14, 2026, 777]) {
  test(`differential: with a checkpoint every few revisions, a cold read equals a full replay (seed ${seed})`, async () => {
    await withConversationMessageCheckpointPolicyForTest({ everyRevisions: 3, tailOperations: 5, segmentRows: 3, segmentChars: 900 }, () => withWorkspace(async (workspace) => {
      const random = mulberry32(seed)
      const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]
      const runs = ["r1", "r2", "r3", "r4", "r5"]
      const bodies = ["hello", " hello ", "again", "continue", "a longer body ".repeat(12)]
      const stores = new Map<string, Awaited<ReturnType<typeof storeOf>>>()
      let checkpointReads = 0
      for (let step = 0; step < 90; step += 1) {
        const conversationId = pick(workspace.conversationIds)
        const operation = random()
        if (operation < 0.7) {
          const input: CodevalancheWorkspaceConversationMessageInput[] = Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
            const kind = random()
            const runId = pick(runs)
            const base = { conversationId, title: "T", body: pick(bodies), createdAt: "2026-10-04T00:00:00.000Z", modelId: "m" }
            if (kind < 0.3) return { ...base, id: `desktop-user-${pick(["a", "b", "c", "d"])}`, role: "user" as const }
            if (kind < 0.55) return { ...base, id: `desktop-run-user:${runId}`, role: "user" as const, runId }
            if (kind < 0.85) return { ...base, id: `desktop-run-assistant:${runId}`, role: "assistant" as const, runId, runStatus: "completed" as const }
            return { ...base, id: `plain-${step}`, role: pick(["user", "assistant"] as const), runId: random() < 0.5 ? runId : null }
          })
          await appendWorkspaceConversationMessages({
            workspaceId: workspace.workspaceId, conversationId, messages: input,
            trustRuntimeProvenance: random() < 0.5, trustPersistedRunStatus: random() < 0.3,
          })
        } else if (operation < 0.85) {
          await removeWorkspaceConversationMessages({ workspaceId: workspace.workspaceId, conversationId, runId: pick(runs) })
        } else {
          await completeWorkspaceConversationMessageRuntimeProjection({ workspaceId: workspace.workspaceId, conversationId, runId: pick(runs) })
        }
        const warm = await listAllWorkspaceConversationMessages({ workspaceId: workspace.workspaceId })
        for (const id of workspace.conversationIds) {
          const store = stores.get(id) ?? await storeOf(workspace, id)
          stores.set(id, store)
          const cold = await coldRows(workspace, id, store.directory)
          checkpointReads += cold.kinds.checkpoint
          const expected = strip(await store.fullReplay())
          assert.deepEqual(strip(cold.rows), expected, `step ${step}: cold read of ${id}`)
          assert.deepEqual(strip(warm.filter((row) => row.conversationId === id)), expected, `step ${step}: warm read of ${id}`)
        }
      }
      assert.ok(checkpointReads > 0, "cold reads went through checkpoints")
      let referenced = 0
      let written = 0
      for (const store of stores.values()) {
        written += (await store.files("segments")).length
        for (const name of await store.files("checkpoints")) {
          referenced += (JSON.parse(await fs.readFile(path.join(store.directory, "checkpoints", name), "utf8")) as { segments: unknown[] }).segments.length
        }
      }
      assert.ok(written < referenced, `checkpoints reuse unchanged segments (${written} written, ${referenced} referenced)`)
    }))
  })
}
