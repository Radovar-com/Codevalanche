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
 * never started. The launch itself is native now (agents_owners_plugins_tests.rs,
 * plugin_launch.rs); this repeats the proof about the CLI whenever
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
