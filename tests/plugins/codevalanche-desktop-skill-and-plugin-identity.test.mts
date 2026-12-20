import assert from "node:assert/strict"
import test from "node:test"

import {
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  importCodevalancheDesktopPluginsFromCodex,
  projectCodevalancheDesktopPluginLaunch,
  setCodevalancheDesktopPluginEnabled,
  upsertCodevalancheDesktopPluginEntry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"

/**
 * 16.2 — the selected source is the source that runs.
 *
 * Asserted at the boundary that actually decides: the launch projection that
 * compiles the Codex configuration overrides. No native CLI is started, no
 * user MCP configuration is read, and nothing is installed.
 */

// ---------------------------------------------------------------------------
// 16.2 — the plugin toggle has to reach the harness that loads the server
// ---------------------------------------------------------------------------

async function importedCodexRegistry(enabledInNativeConfig: boolean) {
  const config = [
    "[mcp_servers.github]",
    'command = "npx"',
    'args = ["-y", "@modelcontextprotocol/server-github"]',
    ...(enabledInNativeConfig ? [] : ["enabled = false"]),
  ].join("\n")
  const imported = await importCodevalancheDesktopPluginsFromCodex({
    home: "C:/Users/tester",
    codexHome: "C:/Users/tester/.codex",
    now: "2026-09-13T00:00:00.000Z",
    fs: {
      readText: async (file: string) => (file.endsWith("config.toml") ? config : null),
      listDirectories: async () => [],
    },
  })
  // Only the imported rows: the built-in catalog is not what this asserts.
  let document = { ...createDefaultCodevalancheDesktopPluginRegistryDocument(), entries: [] }
  for (const entry of imported.entries) document = upsertCodevalancheDesktopPluginEntry(document, entry)
  return { document, imported }
}

function codexEnableOverrides(overrides: readonly string[]): readonly string[] {
  return overrides.filter((override) => /^mcp_servers\.[^=]*\.enabled=/u.test(override))
}

test("a native MCP server enabled in the harness config is explicitly disabled when the user turns it off", async () => {
  const { document, imported } = await importedCodexRegistry(true)
  const entry = imported.entries.find((candidate) => candidate.name === "github")
  assert.ok(entry, "the synthetic native config must import one server")
  assert.equal(entry.harnessManaged, false, "the row is presented as ours to control")
  const disabled = setCodevalancheDesktopPluginEnabled(document, { entryId: entry.id, enabled: false })
  assert.ok(disabled)
  const plan = projectCodevalancheDesktopPluginLaunch({ document: disabled, workspaceId: null, harness: "codex" })
  assert.deepEqual(
    codexEnableOverrides(plan.codexConfigOverrides),
    ["mcp_servers.github.enabled=false"],
    "a toggle that moves in our registry and nowhere else leaves the tool loaded",
  )
  assert.equal(plan.enabledEntryIds.includes(entry.id), false)
})

test("a native MCP server disabled in the harness config is explicitly enabled when the user turns it on", async () => {
  const { document, imported } = await importedCodexRegistry(false)
  const entry = imported.entries.find((candidate) => candidate.name === "github")
  assert.ok(entry)
  assert.equal(entry.enabled, false, "the imported row reflects the native config")
  const enabled = setCodevalancheDesktopPluginEnabled(document, { entryId: entry.id, enabled: true })
  assert.ok(enabled)
  const plan = projectCodevalancheDesktopPluginLaunch({ document: enabled, workspaceId: null, harness: "codex" })
  assert.deepEqual(codexEnableOverrides(plan.codexConfigOverrides), ["mcp_servers.github.enabled=true"])
  assert.ok(plan.codexConfigOverrides.some((override) => override.startsWith("mcp_servers.github.command=")))
})

test("one workspace's override never changes another workspace's launch", async () => {
  const { document, imported } = await importedCodexRegistry(true)
  const entry = imported.entries.find((candidate) => candidate.name === "github")
  assert.ok(entry)
  const scoped = setCodevalancheDesktopPluginEnabled(document, {
    entryId: entry.id,
    enabled: false,
    workspaceId: "workspace-a",
  })
  assert.ok(scoped)
  const inA = projectCodevalancheDesktopPluginLaunch({ document: scoped, workspaceId: "workspace-a", harness: "codex" })
  const inB = projectCodevalancheDesktopPluginLaunch({ document: scoped, workspaceId: "workspace-b", harness: "codex" })
  assert.deepEqual(codexEnableOverrides(inA.codexConfigOverrides), ["mcp_servers.github.enabled=false"])
  assert.deepEqual(codexEnableOverrides(inB.codexConfigOverrides), ["mcp_servers.github.enabled=true"])
})

test("a state this harness cannot apply is reported as harness-managed instead of claimed", async () => {
  const { document, imported } = await importedCodexRegistry(true)
  const entry = imported.entries.find((candidate) => candidate.name === "github")
  assert.ok(entry)
  const disabled = setCodevalancheDesktopPluginEnabled(document, { entryId: entry.id, enabled: false })
  assert.ok(disabled)
  // Claude without strict-MCP authority keeps loading whatever the native
  // configuration declares, so this row's Disabled cannot be enforced there.
  const claude = projectCodevalancheDesktopPluginLaunch({
    document: { ...disabled, claudeMcpAuthority: false },
    workspaceId: null,
    harness: "claude-code",
  })
  assert.deepEqual(
    claude.harnessManagedEntryIds,
    [entry.id],
    "a control we cannot enforce must say so rather than report a disabled tool",
  )
  const withAuthority = projectCodevalancheDesktopPluginLaunch({
    document: { ...disabled, claudeMcpAuthority: true },
    workspaceId: null,
    harness: "claude-code",
  })
  assert.deepEqual(withAuthority.harnessManagedEntryIds, [], "strict MCP does enforce it")
  const codex = projectCodevalancheDesktopPluginLaunch({ document: disabled, workspaceId: null, harness: "codex" })
  assert.deepEqual(codex.harnessManagedEntryIds, [], "an explicit Codex override enforces it")
})
