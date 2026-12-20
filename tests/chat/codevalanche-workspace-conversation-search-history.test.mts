import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"
import { appendWorkspaceConversationMessages } from "../../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { createWorkspaceConversation } from "../../lib/codevalanche/workspace/workspaceConversations.ts"
import {
  decodeConversationSearchCursor,
  searchConversationMessagesWithHost,
  searchWorkspaceConversationMessages,
} from "../_helpers/workspaceConversationSearch.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { registerRepositoryImportResolution, withEnv } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

// R14 / REL-02: once history is preserved a project can hold more messages
// than one native search request accepts (1,000). Search must still cover
// every conversation, with the same matching, ordering and paging.

async function withTempRoot(run: () => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "r14-search-"))
  try {
    await withEnv({ CODEVALANCHE_WORKSPACE_ROOT: root, CODEVALANCHE_WORKSPACE_GIT_INIT: "0" }, run)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("search covers every conversation of a preserved history beyond one native request", async () => {
  await withTempRoot(async () => {
    const workspace = await createCodevalancheWorkspace({ name: "R14 search", templateId: "general_code_project" })
    const conversationIds: string[] = []
    for (let conversation = 0; conversation < 11; conversation += 1) {
      const { id } = await createWorkspaceConversation({ workspaceId: workspace.id, title: `History ${conversation}` })
      conversationIds.push(id)
      for (let chunk = 0; chunk < 5; chunk += 1) {
        await appendWorkspaceConversationMessages({
          workspaceId: workspace.id,
          conversationId: id,
          messages: Array.from({ length: 20 }, (_, offset) => {
            const index = chunk * 20 + offset
            return {
              id: `h-${conversation}-${index}`, conversationId: id, role: index % 2 ? "assistant" as const : "user" as const,
              title: "False",
              body: `Preserved history ${conversation === 0 && index === 3 ? "oldestneedle " : ""}message ${index}`,
              createdAt: new Date(Date.UTC(2026, 8, 1 + conversation, 0, 0, index)).toISOString(),
            }
          }),
        })
      }
    }

    const needle = await searchWorkspaceConversationMessages({ workspaceId: workspace.id, query: "oldestneedle" })
    assert.equal(needle.totalMatches, 1)
    assert.deepEqual(needle.results.map((hit) => [hit.conversationId, hit.messageId]), [[conversationIds[0], "h-0-3"]])

    const seen: string[] = []
    let cursor: string | null = null
    let totalMatches = -1
    do {
      const page = await searchWorkspaceConversationMessages({ workspaceId: workspace.id, query: "preserved history", limit: 200, cursor })
      totalMatches = page.totalMatches
      seen.push(...page.results.map((hit) => `${hit.createdAt}|${hit.messageId}`))
      cursor = page.nextCursor
      if (cursor) assert.equal(decodeConversationSearchCursor(cursor), seen.length)
    } while (cursor)
    assert.equal(totalMatches, 1_100)
    assert.equal(new Set(seen).size, 1_100)
    assert.deepEqual(seen, [...seen].sort((left, right) => right.localeCompare(left)), "newest first, as the native order")
  })
})

test("chunked native search returns exactly what one native request returns", async () => {
  const hostPath = resolveCodevalancheKernelHostPath({ env: process.env, repoRoot: process.cwd() })
  assert.ok(hostPath, "the native host is built")
  const messages = Array.from({ length: 90 }, (_, index) => ({
    id: `m-${(index * 37) % 90}-${index % 3 ? "x" : "é"}`,
    conversationId: `c-${index % 4}`,
    role: index % 2 ? "assistant" as const : "user" as const,
    // Few distinct timestamps so ties are decided by message and conversation id.
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index % 5)).toISOString(),
    title: "T",
    body: `${index % 3 ? "alpha" : "alpha beta"} row ${index}`,
  }))
  for (const query of ["alpha", "beta", "row 1", "missing"]) {
    for (const [offset, limit] of [[0, 1], [0, 50], [7, 13], [40, 200], [89, 5], [120, 10]]) {
      const single = await searchConversationMessagesWithHost({ hostPath, messages, query, offset, limit })
      const chunked = await searchConversationMessagesWithHost({ hostPath, messages, query, offset, limit, chunkSize: 7 })
      assert.deepEqual(chunked, single, `${query} @ ${offset}+${limit}`)
    }
  }
})
