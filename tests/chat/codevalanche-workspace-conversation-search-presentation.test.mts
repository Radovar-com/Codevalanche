import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { buildStudioConversationHref, mergeConversationSearchResults } =
  await import("../../app/studio/_components/codevalancheStudioConversationData.ts")

test("a body result's link preserves its exact message ID while a plain conversation still opens normally", () => {
  const messageId = "provider:turn/007?old+é"
  const link = new URL(buildStudioConversationHref("w", "c", messageId), "https://fixture.invalid")
  assert.equal(link.searchParams.get("messageId"), messageId)
  assert.equal(link.searchParams.get("conversationId"), "c")
  assert.equal(buildStudioConversationHref("w", "c"), "/studio?workspaceId=w&conversationId=c")
})

test("sidebar preserves UTF16 highlight after whitespace and a long original snippet", () => {
  for (const word of ["ȘTIINȚĂ", "مرحبا", "世界"]) {
    const snippet = "😀 " + "x ".repeat(51) + word + " rest"
    const start = snippet.indexOf(word)
    const results = mergeConversationSearchResults({
      titleResults: [],
      bodyHitsByWorkspace: [
        {
          workspace: { id: "w" },
          conversations: [{ id: "c", updatedAt: "2026-01-01" }],
          hits: [
            {
              conversationId: "c",
              messageId: "m",
              role: "user",
              createdAt: "2026-01-01",
              snippet,
              snippetMatchStart: start,
              snippetMatchLength: word.length,
            },
          ],
        },
      ],
    } as never)
    const result = results[0] as unknown as {
      snippet: string
      snippetMatchStart: number
      snippetMatchLength: number
    }
    assert.equal(
      result.snippet.slice(result.snippetMatchStart, result.snippetMatchStart + result.snippetMatchLength),
      word,
    )
  }
})

test("sidebar retains server relevance ahead of conversation recency", () => {
  const results = mergeConversationSearchResults({
    titleResults: [],
    bodyHitsByWorkspace: [
      {
        workspace: { id: "w" },
        conversations: [
          { id: "phrase", updatedAt: "2026-01-01" },
          { id: "scattered", updatedAt: "2026-02-01" },
        ],
        hits: [
          {
            conversationId: "phrase",
            messageId: "a",
            role: "user",
            createdAt: "2026-01-01",
            snippet: "alpha beta",
            snippetMatchStart: 0,
            snippetMatchLength: 5,
            relevance: 1,
          },
          {
            conversationId: "scattered",
            messageId: "b",
            role: "user",
            createdAt: "2026-02-01",
            snippet: "alpha elsewhere beta",
            snippetMatchStart: 0,
            snippetMatchLength: 5,
            relevance: 0,
          },
        ],
      },
    ],
  } as never)
  assert.deepEqual(
    results.map((row) => row.conversation.id),
    ["phrase", "scattered"],
  )
})

// COR-S (5 Dec 2026, T13 / §5b.5): a hit inside a folded step names the step,
// so choosing the result opens exactly it; a hit in the words names none.
test("COR-S: a step-output hit carries its run and step to the result; a body hit does not", () => {
  const hit = (conversationId: string, extra: Record<string, unknown>) => ({
    conversationId, messageId: "reply", role: "assistant", createdAt: "2026-01-01",
    snippet: "result: QUARTZ-OUTPUT-4417 ok", snippetMatchStart: 8, snippetMatchLength: 18, ...extra,
  })
  const results = mergeConversationSearchResults({
    titleResults: [],
    bodyHitsByWorkspace: [{
      workspace: { id: "w" },
      conversations: [{ id: "step", updatedAt: "2026-01-02" }, { id: "body", updatedAt: "2026-01-01" }],
      hits: [hit("step", { matchIn: "step", runId: "run-1", stepId: "s2" }), hit("body", {})],
    }],
  } as never) as unknown as Array<{ conversation: { id: string }; matchedEntryId: string; matchedStep?: unknown }>
  const byId = Object.fromEntries(results.map((result) => [result.conversation.id, result]))
  assert.deepEqual(byId.step!.matchedStep, { runId: "run-1", stepId: "s2" })
  assert.equal(byId.step!.matchedEntryId, "message:reply", "the transcript still lands on the answer first")
  assert.equal(byId.body!.matchedStep, undefined)
})
