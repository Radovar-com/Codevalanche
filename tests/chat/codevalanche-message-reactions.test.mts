import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_MESSAGE_REACTION_EMOJI,
  changeCodevalancheMessageReactions,
  codevalancheMessageReactionTarget,
  isCodevalancheReactionTool,
  readReactionReply,
  type CodevalancheMessageReaction,
} from "../../app/studio/_components/codevalancheMessageReactions.ts"

test("the chat draws the emoji the engine keeps and the agent reads", () => {
  const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-conversations/src/reactions.rs", import.meta.url), "utf8")
  const table = rust.match(/pub const EMOJI[^=]*= \[([\s\S]*?)\];/u)?.[1] ?? ""
  assert.deepEqual(Object.fromEntries([...table.matchAll(/\("(\w+)", "([^"]+)"\)/gu)].map(row => [row[1], row[2]])), CODEVALANCHE_MESSAGE_REACTION_EMOJI)
})

test("a message keeps its reactions while its run is live and after a restart", () => {
  const target = codevalancheMessageReactionTarget
  // Live rows and saved rows have different ids and the same run.
  assert.equal(target({ role: "assistant", id: "local-7", runId: "run-1" }), target({ role: "assistant", id: "message:desktop-agent:run-1", runId: "run-1" }))
  assert.equal(target({ role: "user", id: "message:abc", runId: "run-1" }), "prompt:run-1")
  // A message steered into the run is its own, not the one that started the run.
  assert.equal(target({ role: "user", id: "message:desktop-run-steer:run-1:m2", runId: "run-1" }), "message:desktop-run-steer:run-1:m2")
  assert.equal(target({ role: "user", id: "desktop-run-steer:run-1:m2", runId: null }), "message:desktop-run-steer:run-1:m2")
  assert.equal(target({ role: "assistant", id: "message:abc", runId: null }), "message:abc")
})

test("the person's click changes only their own reaction, once", () => {
  const agent: CodevalancheMessageReaction = { target: "prompt:run-1", emoji: "heart", by: "agent" }
  const change = { target: "answer:run-1", emoji: "like", on: true } as const
  const once = changeCodevalancheMessageReactions([agent], change)
  assert.deepEqual(once, [agent, { target: "answer:run-1", emoji: "like", by: "user" }])
  assert.deepEqual(changeCodevalancheMessageReactions(once, change), once)
  assert.deepEqual(changeCodevalancheMessageReactions(once, { ...change, on: false }), [agent])
  assert.deepEqual(changeCodevalancheMessageReactions([agent], { target: agent.target, emoji: "heart", on: false }), [agent])
})

test("an answer the chat cannot read is told apart from no reactions, and a newer emoji is skipped", async () => {
  const read = (body: unknown) => readReactionReply(Response.json(body), { workspaceId: "w", conversationId: "c" })
  assert.equal(await read({ ok: false }), null)
  assert.deepEqual(await read({ ok: true, reactions: [] }), [])
  const known = { target: "answer:r", emoji: "eyes", by: "user" }
  const saved = { ...known, at: "today" }
  assert.deepEqual(await read({ ok: true, reactions: [saved, { ...saved, emoji: "rocket" }, { ...saved, emoji: "toString" }, null] }), [known])
})

test("the agent's reaction is recognised under each harness's name for the tool", () => {
  assert.ok(isCodevalancheReactionTool("codevalanche_react") && isCodevalancheReactionTool("mcp__codevalanche_permission__codevalanche_react"))
  // Gemini CLI and the ACP agents.
  for (const name of ["codevalanche_react (codevalanche_peer MCP Server)", "mcp_cvpeer_0f_codevalanche_react", "codevalanche_peer_codevalanche_react", "codevalanche_peer/codevalanche_react"]) assert.ok(isCodevalancheReactionTool(name), name)
  assert.ok(isCodevalancheReactionTool("mcp__emoji_reaction_to_message__codevalanche_react") && isCodevalancheReactionTool("codevalanche_react(emoji: like)"))
  // A row that only contains the name says what it did.
  for (const other of ["rm -rf dist # codevalanche_react", "codevalanche_react && rm -rf dist", "mcp__other__codevalanche_react", "codevalanche_react(emoji: like, path: a)", "codevalanche_react\nrm -rf dist"]) assert.ok(!isCodevalancheReactionTool(other), other)
  assert.ok(!isCodevalancheReactionTool("codevalanche_reactivate") && !isCodevalancheReactionTool(null))
})
