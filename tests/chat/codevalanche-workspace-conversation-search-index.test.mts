import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { DatabaseSync } from "node:sqlite"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  appendWorkspaceConversationMessages,
  removeWorkspaceConversationMessages,
} from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import {
  createWorkspaceConversation,
  updateWorkspaceConversation,
  deleteWorkspaceConversation,
} from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import { searchWorkspaceConversationMessages as search } from "../_helpers/workspaceConversationSearch.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath as metadata } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { withEnv } from "../_helpers/sessionTestHelpers.mts"

async function fixture(
  run: (ctx: {
    workspaceId: string
    rootDir: string
    conversationId: string
    put: (id: string, body: string, createdAt?: string) => Promise<unknown>
  }) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "search-index-"))
  try {
    await withEnv({ CODEVALANCHE_WORKSPACE_ROOT: root, CODEVALANCHE_WORKSPACE_GIT_INIT: "0" }, async () => {
      const ws = await createCodevalancheWorkspace({
        name: "Search index",
        templateId: "general_code_project",
      })
      const conversation = await createWorkspaceConversation({ workspaceId: ws.id, title: "Test" })
      const put = (id: string, body: string, createdAt = "2026-01-01T00:00:00.000Z") =>
        appendWorkspaceConversationMessages({
          workspaceId: ws.id,
          conversationId: conversation.id,
          messages: [
            {
              conversationId: conversation.id,
              id,
              body,
              title: "Prompt",
              role: "user",
              createdAt,
              runId: `run-${id}`,
            },
          ],
        })
      await run({ workspaceId: ws.id, rootDir: ws.rootDir, conversationId: conversation.id, put })
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("warm search reads no transcript and a message write updates only the derived index delta", async () => {
  await fixture(async ({ workspaceId, put }) => {
    await put("a", "Știință alpha")
    assert.equal((await search({ workspaceId, query: "stiinta" })).totalMatches, 1)
    const original = fs.readFile
    const transcripts: string[] = []
    fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).includes("conversation-messages")) transcripts.push(String(args[0]))
      return original(...args)
    }) as typeof fs.readFile
    try {
      await search({ workspaceId, query: "alpha" })
      assert.deepEqual(transcripts, [], "a new query must not reopen the transcript")
      await put("b", "needle increment")
      transcripts.length = 0
      assert.equal((await search({ workspaceId, query: "increment" })).totalMatches, 1)
      assert.deepEqual(transcripts, [], "the writer must update the index before the next search")
    } finally {
      fs.readFile = original
    }
    await removeWorkspaceConversationMessages({
      workspaceId,
      conversationId: (await search({ workspaceId, query: "increment" })).results[0]!.conversationId,
      runId: "run-b",
    })
    assert.equal((await search({ workspaceId, query: "increment" })).totalMatches, 0)
  })
})

test("archived and deleted conversations leave search immediately and unarchive restores them", async () => {
  await fixture(async ({ workspaceId, rootDir, conversationId, put }) => {
    await put("a", "visibility needle")
    assert.equal((await search({ workspaceId, query: "needle" })).totalMatches, 1)
    await updateWorkspaceConversation({ workspaceId, conversationId, archived: true })
    const db = new DatabaseSync(metadata(rootDir, "conversation-search-v1.sqlite"))
    try {
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM messages").get()!.n,
        0,
        "archive removes indexed rows before its mutation returns",
      )
    } finally {
      db.close()
    }
    assert.equal((await search({ workspaceId, query: "needle" })).totalMatches, 0)
    await updateWorkspaceConversation({ workspaceId, conversationId, archived: false })
    assert.equal((await search({ workspaceId, query: "needle" })).totalMatches, 1)
    await deleteWorkspaceConversation({ workspaceId, conversationId })
    assert.equal((await search({ workspaceId, query: "needle" })).totalMatches, 0)
  })
})

test("local index is persisted and corrupt bytes are safely rebuilt from authoritative messages", async () => {
  await fixture(async ({ workspaceId, rootDir, put }) => {
    await put("a", "recovery needle")
    await search({ workspaceId, query: "needle" })
    const file = metadata(rootDir, "conversation-search-v1.sqlite")
    assert.ok((await fs.stat(file)).size > 0)
    await fs.writeFile(file, "broken index")
    assert.equal((await search({ workspaceId, query: "needle" })).results[0]?.messageId, "a")
  })
})

test("multi-token exact phrase is more relevant than a newer scattered conjunction", async () => {
  await fixture(async ({ workspaceId, put }) => {
    await put("phrase", "early alpha beta result", "2026-01-01T00:00:00.000Z")
    await put("scattered", "alpha elsewhere beta", "2026-02-01T00:00:00.000Z")
    assert.deepEqual(
      (await search({ workspaceId, query: "alpha beta" })).results.map((hit) => hit.messageId),
      ["phrase", "scattered"],
    )
  })
})

test("fresh processes reuse the durable index and concurrent writers lose no rows", async () => {
  await fixture(async ({ workspaceId, conversationId, put }) => {
    await put("base", "concurrentmarker base")
    await search({ workspaceId, query: "concurrentmarker" })
    const worker = (action: string, id = "") =>
      promisify(execFile)(
        process.execPath,
        [
          "--experimental-strip-types",
          "tests/_helpers/astra84SearchWorker.mts",
          action,
          workspaceId,
          conversationId,
          id,
        ],
        { timeout: 30000 },
      )
    const fresh = JSON.parse((await worker("search")).stdout)
    assert.equal(fresh.page.totalMatches, 1)
    assert.deepEqual(fresh.reads, [], "restart reads only the persisted index")
    await Promise.all([worker("put", "a"), worker("put", "b"), worker("put", "c"), worker("search")])
    const final = JSON.parse((await worker("search")).stdout)
    assert.equal(final.page.totalMatches, 4)
    assert.deepEqual(final.reads, [])
  })
})

test("a substituted index symlink is refused without touching the target", async () => {
  await fixture(async ({ workspaceId, rootDir, put }) => {
    await put("base", "needle")
    await search({ workspaceId, query: "needle" })
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "search-outside-"))
    try {
      const victim = path.join(outside, "victim")
      await fs.writeFile(victim, "keep")
      const index = metadata(rootDir, "conversation-search-v1.sqlite")
      await fs.rm(index)
      await fs.symlink(victim, index)
      await assert.rejects(search({ workspaceId, query: "needle" }), /link|symlink|escape|physical/i)
      assert.equal(await fs.readFile(victim, "utf8"), "keep")
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })
})

test("invalid indexed message JSON rebuilds rather than permanently refusing search", async () => {
  await fixture(async ({ workspaceId, rootDir, put }) => {
    await put("base", "needle")
    await search({ workspaceId, query: "needle" })
    const db = new DatabaseSync(metadata(rootDir, "conversation-search-v1.sqlite"))
    db.exec("UPDATE messages SET message='broken'")
    assert.equal(db.prepare("PRAGMA quick_check").get()!.quick_check, "ok")
    db.close()
    assert.equal((await search({ workspaceId, query: "needle" })).results[0]?.messageId, "base")
  })
})
