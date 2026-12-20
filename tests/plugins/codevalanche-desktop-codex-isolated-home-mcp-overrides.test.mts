/**
 * Audit B, D3 — a disabled imported Codex MCP server was switched off with a
 * bare `-c mcp_servers.<key>.enabled=false` on EVERY Codex launch, including
 * local-model, API-key and gateway runs that launch with their own
 * `CODEX_HOME`, whose `config.toml` defines no server at all.
 *
 * Proven against the bundled codex-cli 0.156.0 on 2026-09-23, in a temporary
 * `CODEX_HOME` whose config.toml held only `model_provider = "openai"`:
 *
 *   codex mcp list                                   -> exit 0
 *   codex -c mcp_servers.vercel.enabled=false mcp list
 *     -> "Error: failed to load bootstrap configuration / invalid transport
 *         in `mcp_servers.vercel`", exit 1
 *
 * and with `[mcp_servers.vercel] url = "https://mcp.vercel.com"` added, the
 * same override loads and lists the server as disabled (exit 0). So the run
 * never started. The last test repeats that proof whenever
 * CODEVALANCHE_TEST_CODEX_EXE points at a codex binary.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopPluginCodexThreadConfig,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  upsertCodevalancheDesktopPluginEntry,
  type CodevalancheDesktopPluginEntry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { prepareCodevalancheDesktopPluginLaunchArgs } from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"

const NOW = "2026-09-23T08:00:00.000Z"

function importedCodexServer(input: { key: string; enabled: boolean; url: string }): CodevalancheDesktopPluginEntry {
  return {
    id: `mcp:codex:${input.key}`,
    kind: "mcp",
    name: input.key,
    nativeKey: input.key,
    description: "~/.codex/config.toml",
    origin: "codex",
    sourceLabel: "Codex",
    catalogId: null,
    iconId: "mcp",
    enabled: input.enabled,
    harnessManaged: false,
    harnesses: ["claude-code", "codex"],
    mcp: { type: "http", url: input.url, headers: {} },
    pluginDir: null,
    skillDir: null,
    builtinToolNames: [],
    addedAt: NOW,
    updatedAt: NOW,
  }
}

async function withHomes(run: (homes: { isolated: string; own: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-codex-homes-"))
  const isolated = path.join(root, "codex-local-homes", "scope")
  const own = path.join(root, "own-codex")
  await mkdir(isolated, { recursive: true })
  await mkdir(own, { recursive: true })
  // The shape of an isolated home (codexCliApiKeyHome.ts,
  // codexCliLocalEngineHome.ts): a model provider and no MCP server.
  await writeFile(path.join(isolated, "config.toml"), [
    "# isolated home: provider only",
    "model_provider = \"openai\"",
  ].join("\n"), "utf8")
  // The user's own home, where the imported server really is defined.
  await writeFile(path.join(own, "config.toml"), [
    "[mcp_servers.vercel]",
    "url = \"https://mcp.vercel.com\"",
  ].join("\n"), "utf8")
  try {
    await run({ isolated, own })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("a disabled imported Codex server is not named on a launch whose CODEX_HOME does not define it", async () => {
  await withHomes(async ({ isolated, own }) => {
    const document = upsertCodevalancheDesktopPluginEntry(
      createDefaultCodevalancheDesktopPluginRegistryDocument(),
      importedCodexServer({ key: "vercel", enabled: false, url: "https://mcp.vercel.com" }),
    )
    // Since aee6cd5d9 MCP definitions travel as private thread/start config,
    // never argv: the switch-off is pinned on the thread config.
    const local = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: "ws", document, codexHome: isolated })
    assert.deepEqual(local.extraArgs, [])
    assert.equal(
      Object.keys(buildCodevalancheDesktopPluginCodexThreadConfig(local.plan)).some((key) => key.startsWith("mcp_servers.vercel.")),
      false,
      `the isolated-home launch names a server its config does not define: ${JSON.stringify(buildCodevalancheDesktopPluginCodexThreadConfig(local.plan))}`,
    )

    // The user's own home still gets the switch-off: there the definition
    // exists and would otherwise load.
    const native = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: "ws", document, codexHome: own })
    assert.deepEqual(native.extraArgs, [])
    assert.deepEqual(buildCodevalancheDesktopPluginCodexThreadConfig(native.plan), { "mcp_servers.vercel.enabled": false })
  })
})

test("an ENABLED imported Codex server is declared in full on an isolated home, so it is usable there", async () => {
  await withHomes(async ({ isolated }) => {
    const document = upsertCodevalancheDesktopPluginEntry(
      createDefaultCodevalancheDesktopPluginRegistryDocument(),
      importedCodexServer({ key: "vercel", enabled: true, url: "https://mcp.vercel.com" }),
    )
    const local = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: "ws", document, codexHome: isolated })
    // Private thread config since aee6cd5d9; argv carries no MCP data.
    assert.deepEqual(local.extraArgs, [])
    assert.deepEqual(buildCodevalancheDesktopPluginCodexThreadConfig(local.plan), {
      "mcp_servers.vercel.enabled": true,
      "mcp_servers.vercel.url": "https://mcp.vercel.com",
    }, "an enabled server carries its whole definition, so no bare key is ever emitted")
  })
})

test("a home whose config.toml cannot be read defines no server, and a stale import is not named either", async () => {
  await withHomes(async ({ own }) => {
    // Imported earlier; since removed from the user's own config.toml.
    const document = upsertCodevalancheDesktopPluginEntry(
      createDefaultCodevalancheDesktopPluginRegistryDocument(),
      importedCodexServer({ key: "removed-since", enabled: false, url: "https://mcp.example.invalid/mcp" }),
    )
    const stale = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "codex", workspaceId: "ws", document, codexHome: own })
    assert.deepEqual(stale.extraArgs, [])
    const missing = await prepareCodevalancheDesktopPluginLaunchArgs({
      harness: "codex",
      workspaceId: "ws",
      document,
      codexHome: path.join(own, "does-not-exist"),
    })
    assert.deepEqual(missing.extraArgs, [])
  })
})

const codexExe = process.env.CODEVALANCHE_TEST_CODEX_EXE?.trim() || ""

test("codex-cli itself refuses a bare enabled=false for a server its home lacks (live proof)", {
  skip: codexExe && existsSync(codexExe) ? false : "set CODEVALANCHE_TEST_CODEX_EXE to a codex binary to run the live proof",
}, async () => {
  await withHomes(async ({ isolated, own }) => {
    const run = (home: string, args: string[]) => spawnSync(codexExe, args, {
      // Only the temporary home: nothing of the user's own Codex is read.
      env: { ...process.env, CODEX_HOME: home },
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    })
    const refused = run(isolated, ["-c", "mcp_servers.vercel.enabled=false", "mcp", "list"])
    assert.notEqual(refused.status, 0, "the isolated home accepted an override for a server it does not define")
    assert.match(`${refused.stderr}${refused.stdout}`, /mcp_servers\.vercel/u)
    const accepted = run(own, ["-c", "mcp_servers.vercel.enabled=false", "mcp", "list"])
    assert.equal(accepted.status, 0, `${accepted.stderr}`)
  })
})
