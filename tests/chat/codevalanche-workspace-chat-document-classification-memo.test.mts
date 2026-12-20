import assert from "node:assert/strict"
import test from "node:test"
import {
  projectAssistantMessageBodyForDisplay,
  resolveAssistantSerializedDocumentLanguage,
  resolveFinishedAssistantSerializedDocumentLanguage,
} from "../../app/studio/_components/chatMessageMarkdown.ts"
import { createCodevalancheFinishedMessageMemo } from "../../app/studio/_components/transcript/finishedMessageMemo.ts"

const identity = { workspaceId: "false-workspace-a", conversationId: "false-chat-a", messageId: "false-message" }

test("finished document classification reuses a real JSON parse result across remounts", () => {
  const memo = createCodevalancheFinishedMessageMemo()
  const nativeParse = JSON.parse
  let parses = 0
  JSON.parse = (text, reviver) => { parses += 1; return nativeParse(text, reviver) }
  try {
    const input = { ...identity, body: '{"count":401,"id":"false-id"}', memo }
    assert.equal(resolveFinishedAssistantSerializedDocumentLanguage(input), "json")
    assert.equal(parses, 1)
    assert.equal(resolveFinishedAssistantSerializedDocumentLanguage({ ...input }), "json")
    assert.equal(parses, 1, "remount with identical context/content avoids the actual parser")
    assert.equal(memo.hits, 1)
    for (const change of [
      { body: '{"count":402,"id":"false-id"}' },
      { workspaceId: "false-workspace-b" },
      { conversationId: "false-chat-b" },
      { messageId: "false-message-b" },
    ]) assert.equal(resolveFinishedAssistantSerializedDocumentLanguage({ ...input, ...change }), "json")
    assert.equal(parses, 5, "revision and each ownership context are genuine misses")
    assert.equal(memo.entries.size, 5)
  } finally { JSON.parse = nativeParse }
})

test("streaming bypass and final display provenance retain the exact classifier meaning", () => {
  const memo = createCodevalancheFinishedMessageMemo()
  const input = { ...identity, body: "ordinary prose", memo }
  assert.equal(resolveFinishedAssistantSerializedDocumentLanguage(input), null)
  assert.equal(resolveFinishedAssistantSerializedDocumentLanguage(input), null)
  assert.equal([...memo.entries.values()][0]!.value, "", "a cached null classification has a distinct empty-string value")
  const before = { hits: memo.hits, misses: memo.misses, bytes: memo.bytes, size: memo.entries.size }
  for (const body of ['{"ok":true}', "name: false-fixture\nvalue: 401", "ordinary text"]) {
    assert.equal(resolveFinishedAssistantSerializedDocumentLanguage({ ...input, body, streaming: true }), resolveAssistantSerializedDocumentLanguage(body))
  }
  assert.deepEqual({ hits: memo.hits, misses: memo.misses, bytes: memo.bytes, size: memo.entries.size }, before)
  const canonical = '{"ok":true}\n\n## Status\nThe run finished.'
  for (const hasRuntimeGeneratedNormalSuccessReceipt of [false, true]) {
    const body = projectAssistantMessageBodyForDisplay(canonical, { hasRuntimeGeneratedNormalSuccessReceipt })
    assert.equal(resolveFinishedAssistantSerializedDocumentLanguage({ ...input, body }), hasRuntimeGeneratedNormalSuccessReceipt ? "json" : null)
  }
  for (const body of ["name: fixture\nvalue: 401", "名前: fixture\n値: 401", "اسم: fixture\nقيمة: 401"]) {
    assert.equal(resolveFinishedAssistantSerializedDocumentLanguage({ ...input, body }), "yaml")
  }
})

test("classification shares the existing byte budget and gives a measurable finished-YAML hit", (t) => {
  const memo = createCodevalancheFinishedMessageMemo({ byteBudget: 512 })
  const body = "metadata:\n" + "  - fixture-value\n".repeat(8000)
  const input = { ...identity, body, memo }
  assert.equal(resolveFinishedAssistantSerializedDocumentLanguage(input), "yaml")
  const measure = (compute: () => unknown) => {
    const samples = []
    for (let index = 0; index < 7; index += 1) { const start = performance.now(); assert.equal(compute(), "yaml"); samples.push(performance.now() - start) }
    return samples.sort((a, b) => a - b)[3]!
  }
  const full = measure(() => resolveAssistantSerializedDocumentLanguage(body))
  const hit = measure(() => resolveFinishedAssistantSerializedDocumentLanguage(input))
  t.diagnostic(JSON.stringify({ bytes: body.length, fullClassificationMs: full, cachedClassificationMs: hit }))
  assert.equal(memo.hits, 7)
  assert.ok(hit < full, "a finished cache hit avoids structural YAML scans beyond its content-hash cost")
  for (let index = 0; index < 20; index += 1) resolveFinishedAssistantSerializedDocumentLanguage({ ...input, messageId: `false-message-${index}` })
  assert.ok(memo.bytes <= memo.byteBudget)
  assert.ok(memo.evictions > 0)
})
