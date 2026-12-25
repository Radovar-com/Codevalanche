import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheDesktopPluginCodexAppServerArgs,
  buildCodevalancheDesktopPluginCodexThreadConfig,
  createCodevalancheDesktopUserMcpPluginEntry,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  projectCodevalancheDesktopPluginLaunch,
  upsertCodevalancheDesktopPluginEntry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { proveNativeCodexMcpChannel } from "../_helpers/security/nativeCodexMcpChannel.mts"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION } from "../../lib/desktop/codevalancheDesktopCodexCliIdentity.ts"

// Moved verbatim from the negative audit lane; also prove the server was not dropped.
for (const transport of [
  { type: "http", url: "https://mcp.example.invalid/?api_key=opaque-audit-credential", headers: {} },
  { type: "stdio", command: "mcp", args: ["--token", "opaque-audit-credential"], env: {} },
] as const) {
  test(`S-04: Codex ${transport.type} launch keeps credentials out of the parent command line`, () => {
    const entry = createCodevalancheDesktopUserMcpPluginEntry({ name: "Audit", transport, now: "2026-10-17T12:00:00.000Z" })
    assert.ok(entry)
    const document = upsertCodevalancheDesktopPluginEntry(createDefaultCodevalancheDesktopPluginRegistryDocument(), entry)
    const plan = projectCodevalancheDesktopPluginLaunch({ document, harness: "codex", workspaceId: "audit" })
    const args = buildCodevalancheDesktopPluginCodexAppServerArgs(plan)
    assert.equal(JSON.stringify(args).includes("opaque-audit-credential"), false,
      "The -c MCP URL/argv overrides expose the credential in the process command line")
    assert.ok(JSON.stringify(buildCodevalancheDesktopPluginCodexThreadConfig(plan)).includes("opaque-audit-credential"))
    assert.deepEqual(plan.enabledEntryIds, [entry.id])
  })
}

test(`bundled Codex ${CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION}: private MCP start/resume/fork preserve tools and history across parallel processes`, {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const result = await proveNativeCodexMcpChannel()
  t.diagnostic(JSON.stringify(result))
})
