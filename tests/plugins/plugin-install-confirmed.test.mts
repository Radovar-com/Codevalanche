import assert from "node:assert/strict"
import test from "node:test"
import { readPluginReceipt } from "../../lib/desktop/plugins/readPluginSnapshot.ts"

const body = { action: "install_catalog", catalogId: "sample" }

function page(installKind: string, origin: string, matched = true) {
  const harness = installKind === "codex-plugin" ? "codex" : "claude-code"
  const id = `skill:${harness}:sample@market`
  return { ok: true, workspaceId: null, platform: "win32", entryId: id,
    registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [{
      id, kind: "plugin", name: "Sample", description: "", origin, sourceLabel: "", catalogId: null, iconId: "skill",
      enabled: true, effectiveEnabled: true, workspaceOverride: null, harnessManaged: true, harnesses: [harness],
      mcp: null, pluginDir: null, builtinToolNames: [] }] },
    catalog: [{ id: "sample", kind: "plugin", name: "Sample", verifiedAt: "", sources: [], descriptionKey: "", sourceLabel: "", sourceUrl: "",
      installKind, iconId: "skill", installCommand: null, installUrl: null, availability: "installed",
      matchedEntryIds: matched ? [id] : [] }] }
}

for (const [installKind, origin] of [["claude-plugin", "claude-code"], ["codex-plugin", "codex"]] as const) {
  test(`a finished ${installKind} install is confirmed, not reported as a failed save`, async () => {
    assert.equal((await readPluginReceipt(Response.json(page(installKind, origin)), null, body)).ok, true)
  })
  test(`a ${installKind} answer about another tool or another listing is not a confirmation`, async () => {
    const other = origin === "codex" ? "claude-code" : "codex"
    assert.equal((await readPluginReceipt(Response.json(page(installKind, other)), null, body)).ok, false)
    assert.equal((await readPluginReceipt(Response.json(page(installKind, origin, false)), null, body)).ok, false)
  })
}
