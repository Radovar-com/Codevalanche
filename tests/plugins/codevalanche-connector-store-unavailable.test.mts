import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheDesktopPluginsRows, createCodevalancheDesktopPluginsLabels,
  type CodevalancheDesktopPluginsSnapshot,
} from "../../app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts"

const { connectorStatusText } = createCodevalancheDesktopPluginsLabels((key) => key, {})

function installedRow(connectors: CodevalancheDesktopPluginsSnapshot["connectors"]) {
  const snapshot = {
    ok: true, workspaceId: null, platform: "linux",
    registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [{
      id: "service", kind: "mcp", name: "Service", description: "", origin: "catalog", sourceLabel: "Lab",
      catalogId: "service", iconId: "generic", enabled: true, effectiveEnabled: true, workspaceOverride: null,
      harnessManaged: false, harnesses: ["codex"], pluginDir: null, builtinToolNames: [],
      mcp: { type: "http", url: "https://service.invalid", headerNames: [] },
    }] },
    catalog: [{ id: "service", kind: "mcp", name: "Service", descriptionKey: "", iconId: "generic", sourceLabel: "Lab",
      sourceUrl: "", installKind: "mcp-http", installUrl: null, installCommand: null, availability: "available",
      matchedEntryIds: ["service"], verifiedAt: "", sources: [], connect: { state: "available" } }],
    connectors,
  } as CodevalancheDesktopPluginsSnapshot
  const { installed } = buildCodevalancheDesktopPluginsRows({ snapshot, tab: "mcps", query: "", describeCatalog: () => "" })
  return installed[0]!.connector!
}

test("a sign-in store that cannot be read is not shown as signed out", () => {
  const unreadable = installedRow({ storeAvailable: false, pendingConnectorIds: [], items: [] })
  assert.equal(connectorStatusText(unreadable), "settings.providers.statusUnavailable")
  const empty = installedRow({ storeAvailable: true, pendingConnectorIds: [], items: [] })
  assert.equal(connectorStatusText(empty), "settings.plugins.connector.status.notConnected")
})
