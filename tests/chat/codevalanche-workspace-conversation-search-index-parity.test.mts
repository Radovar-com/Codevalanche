import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { DatabaseSync } from "node:sqlite"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { listAllWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import {
  searchWorkspaceConversationMessages as search,
  searchConversationMessagesWithHost,
} from "../_helpers/workspaceConversationSearch.ts"
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath as metadata } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { mutateConversationSearchIndex } from "../../lib/codevalanche/workspace/workspaceConversationSearchIndex.ts"
import { withEnv } from "../_helpers/sessionTestHelpers.mts"

async function fixture(run: (ws: Awaited<ReturnType<typeof createCodevalancheWorkspace>>) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "search-parity-"))
  try {
    await withEnv({ CODEVALANCHE_WORKSPACE_ROOT: root, CODEVALANCHE_WORKSPACE_GIT_INIT: "0" }, async () =>
      run(await createCodevalancheWorkspace({ name: "Parity", templateId: "general_code_project" })),
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}
const corpus = [
  "ȘTIINȚĂ ăâîșț",
  "a\u0306 s\u0326 t\u0326",
  "مرحبا بالعالم العربية",
  "中文世界你好",
  "😀🌍 Știință",
  "ΟΣ ΟΣΑ Σ ος οσα σ",
  "İ I ı i",
  "alpha beta gamma",
  "alpha elsewhere beta",
  'a%b_c [x] "quoted" OR 1=1',
  "abc\0def needle",
  "q\u{1AB0}z",
  "Straße STRASSE",
  "한글 테스트",
  "café ﬃ ﬁ Æ Ø",
  "a\uFEFFb\u00A0c",
  "x ".repeat(120) + "needle after long prefix",
]

test("index equals Rust over 1300 multilingual messages and hundreds of query/page cases", async () => {
  await fixture(async (ws) => {
    const messages = Array.from({ length: 1300 }, (_, i) => ({
      id: `m-${i}`,
      conversationId: `c-${i % 103}`,
      role: i % 2 ? "user" : "assistant",
      title: "Prompt",
      body: corpus[i % corpus.length] + ` group${i % 29}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + (i % 13) * 1000).toISOString(),
      modelId: "",
      runId: null,
    }))
    await fs.writeFile(
      metadata(ws.rootDir, "conversation-messages.json"),
      JSON.stringify({ workspaceId: ws.id, messages }),
    )
    const stored = await listAllWorkspaceConversationMessages({ workspaceId: ws.id })
    const hostPath = resolveCodevalancheKernelHostPath()!
    const queries = [
      "stiinta",
      "ȘTIINȚĂ",
      "ă",
      "a",
      "ș",
      "t",
      "مرحبا",
      "العربية",
      "世界",
      "世",
      "中文世界",
      "😀",
      "🌍",
      "ΟΣ",
      "οσα",
      "σ",
      "İ",
      "ı",
      "alpha",
      "beta",
      "alpha beta",
      "beta alpha",
      "a%b_c",
      '"quoted"',
      "OR 1=1",
      "def",
      "abc\0def",
      "q\u{1AB0}",
      "Straße",
      "strasse",
      "한글",
      "café",
      "Æ",
      "needle",
      "needle group1",
      "  ",
      "\u0301",
      "absent",
      ...Array.from({ length: 29 }, (_, i) => `group${i}`),
    ]
    for (const query of queries)
      for (const [offset, limit] of [
        [0, 7],
        [7, 23],
        [80, 50],
      ]) {
        const native = await searchConversationMessagesWithHost({
          hostPath,
          messages: stored,
          query,
          offset: 0,
          limit: 200,
        })
        const actual = await search({
          workspaceId: ws.id,
          query,
          limit,
          cursor: Buffer.from(`wcs1:${offset}`).toString("base64"),
        })
        const tokens = query
          .trim()
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .split(/\s+/)
          .filter(Boolean)
        if (tokens.length <= 1) {
          const expected = await searchConversationMessagesWithHost({
            hostPath,
            messages: stored,
            query,
            offset,
            limit,
          })
          assert.deepEqual(actual, expected, `${JSON.stringify(query)} @ ${offset}`)
        } else {
          assert.equal(actual.totalMatches, native.totalMatches, query)
          for (const { relevance: _relevance, ...hit } of actual.results)
            assert.ok(
              native.results.some((old) => JSON.stringify(old) === JSON.stringify(hit)),
              `same original-text snippet: ${query}`,
            )
        }
      }
  })
})

test("obsolete schema and an interrupted committed mutation rebuild safely", async () => {
  await fixture(async (ws) => {
    const source = metadata(ws.rootDir, "conversation-messages.json")
    const message = {
      id: "a",
      conversationId: "c",
      role: "user",
      title: "Prompt",
      body: "original needle",
      createdAt: "2026-01-01T00:00:00.000Z",
      modelId: "",
      runId: null,
    }
    await fs.writeFile(source, JSON.stringify({ workspaceId: ws.id, messages: [message] }))
    await search({ workspaceId: ws.id, query: "needle" })
    const db = new DatabaseSync(metadata(ws.rootDir, "conversation-search-v1.sqlite"))
    db.exec("UPDATE meta SET value='obsolete' WHERE key='version'")
    db.close()
    assert.equal((await search({ workspaceId: ws.id, query: "needle" })).totalMatches, 1)
    await assert.rejects(
      mutateConversationSearchIndex({ workspaceId: ws.id, workspaceRoot: ws.rootDir }, async () => {
        await fs.writeFile(
          source,
          JSON.stringify({ workspaceId: ws.id, messages: [{ ...message, body: "replacement" }] }),
        )
        throw new Error("interrupted after authoritative publication")
      }),
      /interrupted/,
    )
    assert.equal((await search({ workspaceId: ws.id, query: "needle" })).totalMatches, 0)
    assert.equal((await search({ workspaceId: ws.id, query: "replacement" })).totalMatches, 1)
  })
})
