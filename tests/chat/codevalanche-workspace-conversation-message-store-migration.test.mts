import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import type { ZodType } from "zod"

import { withWorkspaceAtomicWriteTestObserver } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { retainWorkspaceConversationMessageGroups } from "../../lib/codevalanche/workspace/workspaceConversationMessageRetention.ts"
import {
  appendWorkspaceConversationMessages,
  CodevalancheWorkspaceConversationMessageSchema,
  listAllWorkspaceConversationMessages,
  listWorkspaceConversationMessages,
  removeWorkspaceConversationMessages,
  type CodevalancheWorkspaceConversationMessage,
  type CodevalancheWorkspaceRunConversationMessage,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { conversationMessageStoreKey } from "../../lib/codevalanche/workspace/workspaceConversationMessageJournal.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createBoundedJsonLedger } from "../../lib/codevalanche/workspace/workspaceLedger.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 / REL-02 migration from the single workspace ledger to per-conversation
// storage: exact backup, strict refusal, crash before publication, restart,
// and an old-format build that must refuse rather than overwrite.

type Message = CodevalancheWorkspaceConversationMessage
const LEDGER = ".creator/conversation-messages.json"

async function withWorkspace<T>(run: (input: { workspaceId: string; root: string; a: string; b: string }) => Promise<T>) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r14-migration-"))
  try {
    return await withEnv({
      CODEVALANCHE_WORKSPACE_ROOT: path.join(temp, "workspaces"),
      CODEVALANCHE_WORKSPACE_GIT_INIT: "0",
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(temp, "user-data"),
    }, async () => {
      const workspace = await createCodevalancheWorkspace({ name: "R14 migration", templateId: "general_code_project" })
      const a = await createWorkspaceConversation({ workspaceId: workspace.id, title: "A" })
      const b = await createWorkspaceConversation({ workspaceId: workspace.id, title: "B" })
      return run({ workspaceId: workspace.id, root: workspace.rootDir, a: a.id, b: b.id })
    })
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
}

function row(conversationId: string, id: string, body: string, second: number, extra: Partial<Message> = {}): Message {
  return CodevalancheWorkspaceConversationMessageSchema.parse({
    id, conversationId, role: second % 2 ? "assistant" : "user", title: "Imported", body,
    createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, second)).toISOString(), ...extra,
  })
}

/** A legacy ledger exactly as the pre-R14 build wrote it, with its own byte layout. */
async function writeLegacyLedger(root: string, workspaceId: string, messages: readonly Message[]) {
  const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, LEDGER)
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
  await fs.writeFile(ledgerPath, `${JSON.stringify({ workspaceId, messages }, null, 2)}\n`, "utf8")
  return { ledgerPath, bytes: await fs.readFile(ledgerPath) }
}

// The pre-R14 writer's ledger definition (main 37f5bc5f6), as an older build
// running beside this one would open it.
function openOldFormatWriter() {
  const document = z.object({ workspaceId: z.string().min(1), messages: z.array(CodevalancheWorkspaceConversationMessageSchema) })
  return createBoundedJsonLedger<Message, z.infer<typeof document>>({
    relativePath: LEDGER,
    entrySchema: CodevalancheWorkspaceConversationMessageSchema as unknown as ZodType<Message>,
    max: 1000,
    retainEntries: (entries, max) => retainWorkspaceConversationMessageGroups(entries, max),
    document: {
      schema: document as unknown as ZodType<z.infer<typeof document>>,
      getEntries: (value) => value.messages,
      build: ({ workspaceId, entries, previousDocument }) => ({
        workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown", messages: entries,
      }),
    },
  })
}

const strip = <T extends CodevalancheWorkspaceRunConversationMessage>(rows: readonly T[]) => JSON.parse(JSON.stringify(rows)) as T[]
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")

async function list(workspaceId: string, conversationId: string) {
  return strip(await listWorkspaceConversationMessages({ workspaceId, conversationId }))
}

function spawnRestartedProcess(input: { workspaceId: string; conversationId: string; message: Partial<Message> }) {
  const repo = process.cwd()
  const source = `
    await import(${JSON.stringify(pathToFileURL(path.join(repo, "tests/_helpers/declareTestRuntime.mts")).href)});
    const helpers = await import(${JSON.stringify(pathToFileURL(path.join(repo, "tests/_helpers/sessionTestHelpers.mts")).href)});
    helpers.registerRepositoryImportResolution();
    const messages = await import(${JSON.stringify(pathToFileURL(path.join(repo, "lib/codevalanche/workspace/workspaceConversationMessages.ts")).href)});
    const input = JSON.parse(process.env.R14_RESTART_INPUT);
    await messages.appendWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId: input.conversationId, messages: [input.message] });
  `
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types", "--experimental-specifier-resolution=node", "--input-type=module", "--eval", source,
    ], { cwd: repo, env: { ...process.env, R14_RESTART_INPUT: JSON.stringify(input) }, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    child.stdout.on("data", (chunk) => { output += String(chunk) })
    child.stderr.on("data", (chunk) => { output += String(chunk) })
    child.on("error", reject)
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`restarted process exited ${code}: ${output}`)))
  })
}

test("migration keeps the exact legacy bytes, every conversation, and refuses an old-format writer", async () => {
  await withWorkspace(async ({ workspaceId, root, a, b }) => {
    const legacy = [
      row(a, "imported-a-0", "naïve — 東京 first", 0),
      row(b, "imported-b-0", "other conversation", 1),
      row(a, "imported-a-1", "answer", 2),
      // A pre-dedupe copy as builds before the storage rule wrote it.
      row(a, "imported-a-1", "answer, corrected", 3, { role: "assistant" }),
      row(b, "imported-b-1", "other answer", 4, { role: "assistant" }),
    ]
    const { ledgerPath, bytes } = await writeLegacyLedger(root, workspaceId, legacy)
    // Until migration the legacy ledger is authoritative, read as it always was.
    assert.equal((await list(workspaceId, a)).length, 3)

    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [
      { id: "after-migration", conversationId: a, role: "user", title: "You", body: "new turn", createdAt: "2026-09-02T00:00:00.000Z" },
    ] })

    const backup = await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(root, `.creator/conversation-messages.v1-${sha256(bytes)}.json`))
    assert.ok(backup.equals(bytes), "the original ledger bytes are preserved exactly")
    const marker = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as Record<string, unknown>
    assert.equal(marker.format, "codevalanche.conversation-messages")
    assert.equal(marker.v, 2)
    assert.equal("messages" in marker, false, "no empty-transcript compatibility envelope")
    assert.deepEqual(marker.legacy, { sha256: sha256(bytes), bytes: bytes.byteLength, backup: `.creator/conversation-messages.v1-${sha256(bytes)}.json` })

    assert.deepEqual((await list(workspaceId, a)).map((message) => [message.id, message.body]), [
      ["imported-a-0", "naïve — 東京 first"],
      ["imported-a-1", "answer, corrected"],
      ["after-migration", "new turn"],
    ])
    assert.deepEqual(await list(workspaceId, b), strip([legacy[1], legacy[4]]))

    const markerBytes = await fs.readFile(ledgerPath)
    const oldWriter = openOldFormatWriter()
    await assert.rejects(oldWriter.update({
      workspaceId, workspaceRoot: root,
      updater: (entries) => [...entries, row(a, "old-build-write", "from an older build", 9)],
    }))
    await assert.rejects(oldWriter.read({ workspaceId, workspaceRoot: root }))
    assert.ok((await fs.readFile(ledgerPath)).equals(markerBytes), "the old format cannot overwrite the marker")
    assert.equal((await list(workspaceId, a)).length, 3)
    assert.equal((await listAllWorkspaceConversationMessages({ workspaceId })).length, 5)
  })
})

test("a blank ledger reads as empty and the first write replaces it, as the workspace ledger did", async () => {
  for (const [label, source] of [["empty", ""], ["whitespace", "  \n\t "]] as const) {
    await withWorkspace(async ({ workspaceId, root, a }) => {
      const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, LEDGER)
      await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
      await fs.writeFile(ledgerPath, source, "utf8")
      assert.deepEqual(await listWorkspaceConversationMessages({ workspaceId, conversationId: a }), [], label)
      await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [
        { id: "first", conversationId: a, role: "user", title: "You", body: "lands", createdAt: "2026-09-02T00:00:00.000Z" },
      ] })
      assert.deepEqual((await listWorkspaceConversationMessages({ workspaceId, conversationId: a })).map((message) => message.id), ["first"], label)
      assert.equal(JSON.parse(await fs.readFile(ledgerPath, "utf8")).legacy, null, `${label}: nothing to back up`)
    })
  }
})

test("truncated, malformed and unknown ledgers are refused and never emptied", async () => {
  const samples: Array<[string, string, RegExp]> = [
    ["truncated", '{"workspaceId":"w","messages":[{"id":"a"', /conversation_messages_ledger_malformed/],
    ["invalid row", '{"workspaceId":"w","messages":[{"id":""}]}', /conversation_messages_ledger_malformed/],
    ["array", "[]", /conversation_messages_ledger_malformed/],
    ["future marker", '{"format":"codevalanche.conversation-messages","v":3,"workspaceId":"w"}', /conversation_messages_ledger_unknown_format/],
    ["unknown versioned", '{"v":2,"messages":[]}', /conversation_messages_ledger_unknown_format/],
  ]
  for (const [label, source, refusal] of samples) {
    await withWorkspace(async ({ workspaceId, root, a }) => {
      const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, LEDGER)
      await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
      await fs.writeFile(ledgerPath, source, "utf8")
      const before = await fs.readFile(ledgerPath)
      await assert.rejects(appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [
        { id: "refused", conversationId: a, role: "user", title: "You", body: "must not land", createdAt: "2026-09-02T00:00:00.000Z" },
      ] }), refusal, label)
      await assert.rejects(listWorkspaceConversationMessages({ workspaceId, conversationId: a }), refusal, label)
      assert.ok((await fs.readFile(ledgerPath)).equals(before), `${label}: source bytes untouched`)
      const metadata = await fs.readdir(path.dirname(ledgerPath))
      assert.deepEqual(metadata.filter((name) => name.startsWith("conversation-messages")), ["conversation-messages.json"], label)
    })
  }
})

test("a crash before the marker keeps the legacy ledger authoritative and a restarted process resumes", async () => {
  await withWorkspace(async ({ workspaceId, root, a, b }) => {
    const legacy = [row(a, "a-0", "a zero", 0), row(b, "b-0", "b zero", 1), row(a, "a-1", "a one", 2), row(b, "b-1", "b one", 3)]
    const { ledgerPath, bytes } = await writeLegacyLedger(root, workspaceId, legacy)
    const turn = { id: "resumed", conversationId: a, role: "user" as const, title: "You", body: "after restart", createdAt: "2026-09-02T00:00:00.000Z" }

    // 1. Stops while seeding: the first conversation is durable, the second is not.
    let heads = 0
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: written }) => {
      if (path.basename(written) === "HEAD.json" && ++heads === 2) throw new Error("injected_seed_crash")
    }, () => appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn] }), "before"), /injected_seed_crash/)
    // 2. Stops after every conversation is durable, before the marker.
    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: written }) => {
      if (path.resolve(written) === path.resolve(ledgerPath)) throw new Error("injected_marker_crash")
    }, () => appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn] }), "before"), /injected_marker_crash/)

    assert.ok((await fs.readFile(ledgerPath)).equals(bytes), "the old format is still the authority")
    assert.deepEqual(await list(workspaceId, a), strip([legacy[0], legacy[2]]))
    assert.deepEqual(await list(workspaceId, b), strip([legacy[1], legacy[3]]))

    // 3. A restarted process retries and completes; nothing is duplicated.
    await spawnRestartedProcess({ workspaceId, conversationId: a, message: turn })
    const marker = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as { legacy: { sha256: string } }
    assert.equal(marker.legacy.sha256, sha256(bytes))
    assert.deepEqual((await list(workspaceId, a)).map((message) => message.id), ["a-0", "a-1", "resumed"])
    assert.deepEqual(await list(workspaceId, b), strip([legacy[1], legacy[3]]))
  })
})

test("a revision that never published HEAD cannot become history, even when its revision number is reused", async () => {
  await withWorkspace(async ({ workspaceId, root, a }) => {
    const message = (id: string, extra: Partial<Message> = {}) => ({
      id, conversationId: a, role: "user" as const, title: "You", body: id, createdAt: "2026-09-02T00:00:00.000Z", ...extra,
    })
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [message("first")] })
    const marker = JSON.parse(await fs.readFile(resolveCodevalancheWorkspaceInternalMetadataPath(root, LEDGER), "utf8")) as { legacy: unknown; storeId: string }
    assert.equal(marker.legacy, null, "a workspace with no legacy ledger needs no backup")

    await assert.rejects(withWorkspaceAtomicWriteTestObserver(({ path: written }) => {
      if (path.basename(written) === "HEAD.json") throw new Error("injected_head_crash")
    }, () => appendWorkspaceConversationMessages({
      workspaceId, conversationId: a, messages: [message("ghost", { runId: "ghost-run", id: "desktop-run-user:ghost-run" })],
    }), "before"), /injected_head_crash/)
    assert.deepEqual((await list(workspaceId, a)).map((row) => row.id), ["first"])

    // The next commit reuses revision 2 under a new batch; the crashed batch's
    // pages, commit descriptor and lookup records are still on disk.
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [message("second")] })
    const conversationDirectory = createHash("sha256").update(a).digest("hex").slice(0, 24)
    const pages = await fs.readdir(resolveCodevalancheWorkspaceInternalMetadataPath(
      root, `.creator/conversation-messages-v2/${marker.storeId}/${conversationDirectory}/pages`,
    ))
    assert.equal(pages.filter((name) => name.startsWith("2-")).length, 2, "two batches wrote revision 2")
    assert.deepEqual((await list(workspaceId, a)).map((row) => row.id), ["first", "second"])
    assert.deepEqual(await removeWorkspaceConversationMessages({ workspaceId, conversationId: a, runId: "ghost-run" }), { removedCount: 0 })

    await appendWorkspaceConversationMessages({
      workspaceId, conversationId: a, messages: [message("ghost", { runId: "ghost-run", id: "desktop-run-user:ghost-run" })],
    })
    assert.deepEqual((await list(workspaceId, a)).map((row) => row.id), ["first", "second", "desktop-run-user:ghost-run"])
    assert.deepEqual(await removeWorkspaceConversationMessages({ workspaceId, conversationId: a, runId: "ghost-run" }), { removedCount: 1 })
  })
})

test("a legacy row matching one row by id and another by run migrates to one row per run, so removing the run leaves no orphan", async () => {
  await withWorkspace(async ({ workspaceId, root, a }) => {
    const user = { role: "user" as const }
    const legacy = [
      row(a, "shared-id", "first copy", 0, { ...user, runId: "run-one" }),
      row(a, "other-id", "second copy", 2, { ...user, runId: "run-two" }),
      // Same id as the first row, same (runId, role) as the second: one storage
      // pass leaves the second row and this one both holding (run-two, user).
      row(a, "shared-id", "third copy", 4, { ...user, runId: "run-two" }),
    ]
    await writeLegacyLedger(root, workspaceId, legacy)
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [
      { id: "after-migration", conversationId: a, role: "user", title: "You", body: "new turn", createdAt: "2026-09-02T00:00:00.000Z" },
    ] })
    const migrated = await list(workspaceId, a)
    assert.deepEqual(migrated.filter((message) => message.runId === "run-two").map((message) => [message.id, message.body]), [
      ["shared-id", "third copy"],
    ], "the write rule run to a fixpoint keeps one row per (runId, role)")
    assert.deepEqual(await removeWorkspaceConversationMessages({ workspaceId, conversationId: a, runId: "run-two" }), { removedCount: 1 })
    const remaining = await list(workspaceId, a)
    assert.deepEqual(remaining.filter((message) => message.runId === "run-two"), [], "no orphan row keeps the removed run")
    assert.deepEqual(remaining.map((message) => message.id), ["after-migration"])
    assert.deepEqual(await removeWorkspaceConversationMessages({ workspaceId, conversationId: a, runId: "run-two" }), { removedCount: 0 })
  })
})

// Sol H1 (4 Oct 2026): a lost marker over durable history is not a new workspace.
const turn = (conversationId: string, id: string, second: number) =>
  ({ id, conversationId, role: "user" as const, title: "You", body: `turn ${id}`, createdAt: new Date(Date.UTC(2026, 9, 4, 0, 0, second)).toISOString() })

test("a blanked or deleted marker over durable history is rebuilt from the one generation it names", async () => {
  await withWorkspace(async ({ workspaceId, root, a }) => {
    const legacy = [row(a, "a-0", "zero", 0), row(a, "a-1", "one", 1), row(a, "a-2", "two", 2)]
    const { ledgerPath } = await writeLegacyLedger(root, workspaceId, legacy)
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, "n-1", 10)] })
    const marker = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as { storeId: string }
    for (const [label, lose] of [
      ["blanked", () => fs.writeFile(ledgerPath, "")],
      ["deleted", () => fs.rm(ledgerPath)],
    ] as const) {
      const before = (await list(workspaceId, a)).length
      await lose()
      assert.equal((await list(workspaceId, a)).length, before, `${label}: every durable message is still read`)
      await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, `after-${label}`, 20 + before)] })
      assert.equal((await list(workspaceId, a)).length, before + 1, `${label}: the next write lands in the same generation`)
      assert.equal((JSON.parse(await fs.readFile(ledgerPath, "utf8")) as { storeId: string }).storeId, marker.storeId, `${label}: the marker is rebuilt, not replaced`)
    }
    assert.deepEqual((await list(workspaceId, a)).slice(0, 3).map((message) => message.id), ["a-0", "a-1", "a-2"])
  })
})

test("a lost marker over a store that began empty is rebuilt the same way", async () => {
  await withWorkspace(async ({ workspaceId, root, a }) => {
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, "first", 1)] })
    const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(root, LEDGER)
    await fs.writeFile(ledgerPath, "  \n")
    assert.deepEqual((await list(workspaceId, a)).map((message) => message.id), ["first"])
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, "second", 2)] })
    assert.deepEqual((await list(workspaceId, a)).map((message) => message.id), ["first", "second"])
  })
})

test("a lost marker that cannot be tied to exactly one generation is refused, with nothing written", async () => {
  await withWorkspace(async ({ workspaceId, root, a }) => {
    const { ledgerPath } = await writeLegacyLedger(root, workspaceId, [row(a, "a-0", "zero", 0)])
    await appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, "n-1", 10)] })
    // A second generation on disk (the empty one) makes the lost marker ambiguous.
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(root, ".creator/conversation-messages-v2")
    await fs.mkdir(path.join(storeRoot, conversationMessageStoreKey(`conversation-messages-v2\u0000${workspaceId}\u0000empty`)))
    await fs.writeFile(ledgerPath, "")
    await assert.rejects(listWorkspaceConversationMessages({ workspaceId, conversationId: a }), /conversation_messages_marker_lost/u)
    await assert.rejects(appendWorkspaceConversationMessages({ workspaceId, conversationId: a, messages: [turn(a, "refused", 11)] }),
      /conversation_messages_marker_lost/u)
    assert.equal(await fs.readFile(ledgerPath, "utf8"), "", "nothing is published over the lost marker")
  })
})
