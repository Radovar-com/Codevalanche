import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"


test("Studio composer does not expose manual agent mode presets", async () => {
  const source = await fs.readFile("app/studio/_components/CodevalancheStudioChatPanel.tsx", "utf8")

  assert.doesNotMatch(source, /AgentModeDropdown/)
  assert.doesNotMatch(source, /AGENT_MODE_OPTIONS/)
  assert.doesNotMatch(source, /Review only|Plan only|Full access/)
})
