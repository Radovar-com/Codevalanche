import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { fetchCodevalancheStudioProjectResources } from "../../app/studio/_components/codevalancheStudioProjectsResourcesModel.ts"
import { readConversationHistoryResponse } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { isRecord } from "../../lib/isRecord.ts"

const target = { workspaceId: "w", conversationId: "c" }

test("a damaged run is left out of an agent's chat, the rest stays", () => {
  const entry = { id: "m", kind: "user", body: "First", createdAt: "now" }
  const read = agentLoopHistory => readConversationHistoryResponse(true, { ok: true, agentLoopHistory,
    report: { workspaceId: "w", entries: [entry], entryTotal: 1, entryLimit: null, entriesTruncated: false } }, target, "worker")
  const good = { id: "run", conversationId: "c", changedPaths: ["a.ts"], attachments: [] }
  for (const bad of [null, { conversationId: "c" }, { ...good, id: "x", changedPaths: "a.ts" }, { ...good, id: "x", attachments: {} }]) {
    const answer = read([good, bad])
    assert.equal(answer.ok, true)
    assert.equal(answer.damaged, true)
    assert.deepEqual(answer.agentLoopHistory, [good])
  }
  assert.equal(read([good]).damaged, false)
  assert.equal(read([good, { ...good, conversationId: "other" }]).ok, false)
})

test("a page names its chat beside a damaged row, and a chat is called deleted only by a whole list", async () => {
  const source = readFileSync(new URL("../../app/studio/_components/PagesSourceCard.tsx", import.meta.url), "utf8").replaceAll("\r", "")
  const code = source.slice(source.indexOf("async function findConversation"), source.indexOf("function Source({item"))
  let conversations
  let extra = {}
  const find = runInNewContext(stripTypeScriptTypes(code) + ";findConversation", { isRecord,
    studioConversationsPath: () => "/conversations", read: async () => ({ ok: true, json: async () => ({ ok: true, conversations, ...extra }) }) })
  const chat = { id: "plan", workspaceId: "w", title: "Plan", archived: false }
  for (const bad of [null, { workspaceId: "w" }, { id: "x", workspaceId: "other" }]) {
    conversations = [bad, chat]
    assert.equal((await find("w", "plan"))?.title, "Plan")
    assert.equal(await find("w", "gone"), null)
  }
  conversations = [chat]
  assert.equal(await find("w", "gone"), "deleted")
  assert.equal(await find("w", "default"), null)
  extra = { nextCursor: "more" }
  assert.equal(await find("w", "gone"), null)
})

test("a model with an empty name does not refuse the list of models", async t => {
  const row = (id, label) => ({ candidateRef: "ref:" + id, model: { id, label }, execution: { harnessId: "claude-code" },
    availability: "limited", quota: { status: "unknown" }, workerDispatch: { allowed: true, basis: "implemented_experimental", liveQualification: "unqualified" } })
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true,
    resourceInventory: { inventoryRevision: "r1", resources: [row("claude:opus", ""), row("claude:sonnet", "Sonnet")] } }))
  const inventory = await fetchCodevalancheStudioProjectResources({ workspaceId: "w", signal: new AbortController().signal })
  assert.deepEqual(inventory.resources.map(item => item.model.label), ["claude:opus", "Sonnet"])
})
