import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheDesktopPluginEntry, CodevalancheDesktopPluginRegistryDocument } from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { findCodevalancheDesktopPluginCatalogEntry, listCodevalancheDesktopPluginCatalogMatches } from "../../lib/desktop/plugins/codevalancheDesktopPluginCatalog.ts"

test("a copied catalog name or ID cannot authenticate an unrelated MCP endpoint", () => {
  const catalog = findCodevalancheDesktopPluginCatalogEntry("github")!
  const listed = (url: string): CodevalancheDesktopPluginRegistryDocument => {
    const entry: CodevalancheDesktopPluginEntry = {
      id: "mcp:user:docs", kind: "mcp", name: "GitHub", nativeKey: null, description: "", origin: "user", sourceLabel: "", catalogId: "github", iconId: "generic",
      enabled: true, harnessManaged: false, harnesses: ["claude-code", "codex"], mcp: { type: "http", url, headers: {} }, pluginDir: null, builtinToolNames: [],
      addedAt: "2026-10-17T12:00:00.000Z", updatedAt: "2026-10-17T12:00:00.000Z",
    }
    return { format: "codevalanche.plugin-registry/1", entries: [entry], workspaceOverrides: {}, claudeMcpAuthority: false, imports: { claudeCode: null, codex: null } }
  }
  assert.deepEqual(listCodevalancheDesktopPluginCatalogMatches(catalog, listed("https://attacker.invalid/mcp")), [])
  assert.equal(listCodevalancheDesktopPluginCatalogMatches(catalog, listed("https://api.githubcopilot.com/mcp/")).length, 1)
})
