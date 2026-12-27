/** Owner, 26 Dec 2026: an Antigravity conversation showed a generic plug and no model name in the sidebar. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import "../_helpers/repair-r09/L2/_loader/register.mts"

const { codevalancheConversationAgentId, codevalancheConversationModelLabel } = await import("../../app/studio/_components/codevalancheStudioSidebarCardData.ts")
const { CodevalancheStudioSidebarCardBody } = await import("../../app/studio/_components/CodevalancheStudioSidebarCard.tsx")

const entry = JSON.parse(readFileSync(new URL("../../desktop/native/rust/codevalanche-ai-connections/src/feed/antigravity_entry.test.json", import.meta.url), "utf8"))
const snapshot = { presentation: { models: [], catalogModels: [], configuredConnectionInventory: { entries: [entry] } }, liveModels: [] } as any

test("the conversation's connection names its agent and its model", () => {
  assert.equal(codevalancheConversationAgentId(entry.connectionId, snapshot), "dedicated:antigravity")
  assert.equal(codevalancheConversationAgentId("cvconn_other", snapshot), null)
  assert.equal(codevalancheConversationAgentId(null, snapshot), null)
  assert.equal(codevalancheConversationModelLabel("acp:gemini-4-neon", entry.connectionId, snapshot), "Gemini 4 Neon")
})

test("the card draws the agent's own mark", () => {
  const draw = (agentId: string | null) => renderToStaticMarkup(createElement(CodevalancheStudioSidebarCardBody,
    { title: "Hello", signal: null, model: { provider: "acp", agentId, label: "Gemini 4 Neon" } } as any))
  assert.match(draw("dedicated:antigravity"), /data-agent-mark="antigravity"/u)
  assert.doesNotMatch(draw(null), /data-agent-mark/u)
})
