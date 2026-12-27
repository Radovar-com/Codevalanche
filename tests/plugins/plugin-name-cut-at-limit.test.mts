import assert from "node:assert/strict"
import test from "node:test"
import { readPluginReceipt } from "../../lib/desktop/plugins/readPluginSnapshot.ts"

test("a server name cut exactly at a space confirms the add and leaves the page editable", async () => {
  const kept = "x".repeat(119), id = "mcp:user:x"
  const row = { id, kind: "mcp", name: kept, description: "", origin: "user", sourceLabel: "", catalogId: null, iconId: "generic",
    enabled: true, effectiveEnabled: true, workspaceOverride: null, harnessManaged: false, harnesses: ["codex"],
    mcp: { type: "stdio", command: "native", args: [], envNames: [] }, pluginDir: null, builtinToolNames: [] }
  const page = { ok: true, workspaceId: null, platform: "win32", catalog: [], entryId: id,
    registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [row] } }
  const answer = await readPluginReceipt(Response.json(page), null, { action: "add_mcp", name: kept + " tail" })
  assert.equal(answer.ok, true)
})
