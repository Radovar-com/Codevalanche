import assert from "node:assert/strict"
import test from "node:test"
import { arrangeCodevalancheCurrentChatModels, classifyCodevalancheChatModel, codevalancheModelVersion } from "../../lib/ai/codevalancheCurrentChatModels.ts"

// The official OpenAI models page, read 8 Nov 2026 (MANDAT your-ais-refacere, part 3).
const OPENAI_CURRENT = ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  "gpt-5.5", "gpt-5.5-pro", "gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.2", "gpt-5.2-pro", "gpt-oss-120b", "gpt-oss-20b"]
const OPENAI_DEPRECATED = ["gpt-5.4-nano", "gpt-5.3-codex", "gpt-5.1", "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "o3-pro", "o3",
  "gpt-4.1", "gpt-4.1-mini", "gpt-4o-mini", "gpt-4o"]
const OPENAI_RETIRED = ["o1", "o4-mini", "gpt-4", "gpt-3.5-turbo", "codex-mini-latest", "gpt-5.1-codex", "gpt-5.3-codex-spark", "chatgpt-4o-latest", "gpt-5-chat-latest", "gpt-4-turbo-preview"]
const NOT_CHAT = ["omni-moderation-latest", "gpt-4o-transcribe", "gpt-6-realtime", "gpt-realtime", "gpt-audio", "gpt-4o-mini-tts", "text-embedding-3-large",
  "gpt-image-1", "dall-e-3", "gpt-4o-search-preview", "gpt-5-search-api", "computer-use-preview", "whisper-1", "gemini-2.5-flash-live", "sora-2"]

test("every current OpenAI chat model is listed, for a Codex subscription and an OpenAI key alike", () => {
  for (const id of OPENAI_CURRENT) {
    assert.equal(classifyCodevalancheChatModel(id), "current", id)
    assert.equal(classifyCodevalancheChatModel("codex:" + id), "current", "codex:" + id)
    assert.equal(classifyCodevalancheChatModel("openai:" + id), "current", "openai:" + id)
  }
})

test("deprecated and retired OpenAI models are hidden", () => {
  for (const id of [...OPENAI_DEPRECATED, ...OPENAI_RETIRED]) assert.equal(classifyCodevalancheChatModel("openai:" + id), "retired", id)
})

test("future chat generations keep provider variants without reviving retired rows", () => {
  for (const prefix of ["codex:", "openai:"]) {
    const current = ["o10-mini", "gpt-7-codex", "gpt-7-preview", "gpt-7-chat-latest", "gpt-7-nano", "gpt-7-turbo", "gpt-6.10-codex-max", "gpt-6.2-preview", "o5"]
    const other = ["o4-mini", "gpt-6.1-preview", "gpt-5.3-codex", "gpt-7-computer-preview", "o5-search", "gpt-7-codex-2030-01-01"]
    const rows = [...other, ...current].map(id => ({ id: prefix + id }))
    assert.deepEqual(arrangeCodevalancheCurrentChatModels(rows, { filter: true }).map(row => row.id), current.map(id => prefix + id))
  }
})

test("models that are not for chat are hidden for every provider", () => {
  for (const id of NOT_CHAT) assert.equal(classifyCodevalancheChatModel(id), "not_chat", id)
})

test("other providers keep their current chat models and lose their retired generations", () => {
  for (const id of ["claude-opus-5-5", "claude-haiku-4-5-20251001", "gemini-3.5-flash", "gemini-2.5-flash", "glm-5.2", "deepseek-v4-pro", "kimi-k3", "grok-4.5", "muse-spark-1.3"])
    assert.equal(classifyCodevalancheChatModel(id), "current", id)
  for (const id of ["claude-3-5-sonnet-20241022", "claude-2.1", "claude-instant-1.2", "gemini-1.5-pro", "gemini-2.0-flash", "gemini-pro"])
    assert.equal(classifyCodevalancheChatModel(id), "retired", id)
})

test("versions read the generation of every naming scheme", () => {
  assert.deepEqual(codevalancheModelVersion("codex:gpt-6.1-sol"), [6, 1])
  assert.deepEqual(codevalancheModelVersion("gpt-6-luna"), [6])
  assert.deepEqual(codevalancheModelVersion("claude-opus-5-5"), [5, 5])
  assert.deepEqual(codevalancheModelVersion("claude-haiku-4-5-20251001"), [4, 5])
  assert.deepEqual(codevalancheModelVersion("gpt-5.4-2026-03-05"), [5, 4])
  assert.deepEqual(codevalancheModelVersion("kimi-k3"), [3])
})

test("newest first, the provider's order inside one version, snapshots under their model, own models last", () => {
  const rows = ["gpt-5.2", "gpt-5.4-2026-03-05", "gpt-6-sol", "gpt-5.4", "gpt-4o", "gpt-6.1-terra", "gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.5-2026-01-10", "gpt-5.5-2026-02-20", "omni-moderation-latest", "my-own"]
    .map(id => ({ id: "codex:" + id }))
  const arranged = arrangeCodevalancheCurrentChatModels(rows, { filter: true, own: row => row.id === "codex:my-own" }).map(row => row.id.slice(6))
  assert.deepEqual(arranged, ["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra", "gpt-5.6-sol", "gpt-5.5-2026-02-20", "gpt-5.4", "gpt-5.2", "my-own"])
})

test("local models are ordered but never filtered", () => {
  const arranged = arrangeCodevalancheCurrentChatModels([{ id: "lmstudio:whisper-1" }, { id: "lmstudio:qwen-3.8" }], { filter: false })
  assert.deepEqual(arranged.map(row => row.id), ["lmstudio:qwen-3.8", "lmstudio:whisper-1"])
})
