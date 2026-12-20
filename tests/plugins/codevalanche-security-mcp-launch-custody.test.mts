import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import {
  createCodevalancheDesktopUserMcpPluginEntry,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  projectCodevalancheDesktopPluginLaunch,
  readCodevalancheDesktopPluginRegistry,
  upsertCodevalancheDesktopPluginEntry,
  writeCodevalancheDesktopPluginRegistry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import type { CodevalancheSecretProtector } from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"

// Exercise real filesystem persistence with real authenticated encryption;
// only the OS key custody is replaced, so this suite runs without any account.
function protector(): CodevalancheSecretProtector {
  const key = randomBytes(32)
  return {
    async protect(values) {
      return values.map(value => {
        const iv = randomBytes(12)
        const cipher = createCipheriv("aes-256-gcm", key, iv)
        const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64")
      })
    },
    async unprotect(values) {
      return values.map(value => {
        const bytes = Buffer.from(value, "base64")
        const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
        cipher.setAuthTag(bytes.subarray(12, 28))
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8")
      })
    },
  }
}

for (const legacy of [false, true]) {
test(`private storage markers are valid literals during ${legacy ? "legacy migration" : "save and reload"}`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cv-mcp-literals-"))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
  const deps = { secretProtector: protector() }
  let document = createDefaultCodevalancheDesktopPluginRegistryDocument()
  for (const [name, transport] of [
    ["LiteralArg", { type: "stdio", command: "mcp", args: ["__CODEVALANCHE_PRIVATE_MCP_ARGS__"], env: {} }],
    ["LiteralUrl", { type: "http", url: "https://private-mcp.invalid/", headers: {} }],
  ] as const) {
    const entry = createCodevalancheDesktopUserMcpPluginEntry({ name, transport, now: "2026-10-17T12:00:00.000Z" })
    assert.ok(entry)
    document = upsertCodevalancheDesktopPluginEntry(document, entry)
  }
  try {
    if (legacy) await writeFile(path.join(root, "plugins-registry.json"), JSON.stringify(document))
    else assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, deps)).ok, true)
    const loaded = await readCodevalancheDesktopPluginRegistry(env, deps)
    assert.equal(loaded.policyRefusal, null)
    assert.deepEqual(loaded.document.entries.map(entry => entry.mcp), document.entries.map(entry => entry.mcp))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
}

for (const legacy of [false, true]) {
  test(`MCP launch credentials stay encrypted and survive ${legacy ? "legacy migration" : "save and reload"}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cv-security-mcp-"))
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const deps = { secretProtector: protector() }
    const args = ["--serve", "--token", "opaque-argv-credential", "line\nwith\"quotes", ""]
    const url = "https://user:url-password@mcp.example.invalid/v1/opaque-path-credential?api_key=query-credential&region=eu#fragment-credential"
    let document = createDefaultCodevalancheDesktopPluginRegistryDocument()
    for (const [name, transport] of [
      ["Process", { type: "stdio", command: "mcp", args, env: {} }],
      ["Hosted", { type: "http", url, headers: {} }],
    ] as const) {
      const entry = createCodevalancheDesktopUserMcpPluginEntry({ name, transport, now: "2026-10-17T12:00:00.000Z" })
      assert.ok(entry)
      document = upsertCodevalancheDesktopPluginEntry(document, entry)
    }
    try {
      if (legacy) await writeFile(path.join(root, "plugins-registry.json"), JSON.stringify(document))
      else assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, deps)).ok, true)
      for (let read = 0; read < 2; read++) {
        const loaded = await readCodevalancheDesktopPluginRegistry(env, deps)
        assert.equal(loaded.policyRefusal, null)
        const plan = projectCodevalancheDesktopPluginLaunch({ document: loaded.document, workspaceId: "audit", harness: "claude-code" })
        assert.deepEqual(plan.mcpServers.Process, { command: "mcp", args })
        assert.deepEqual(plan.mcpServers.Hosted, { type: "http", url })
      }
      const open = await readFile(path.join(root, "plugins-registry.json"), "utf8")
      for (const secret of ["opaque-argv-credential", "url-password", "query-credential", "opaque-path-credential", "fragment-credential"]) {
        assert.equal(open.includes(secret), false, `public registry leaked ${secret}`)
      }
      const sealed = await readFile(path.join(root, "harness-private", "plugin-secrets.json"), "utf8")
      for (const secret of ["opaque-argv-credential", "url-password", "query-credential", "opaque-path-credential", "fragment-credential"]) {
        assert.equal(sealed.includes(secret), false, `private store kept ${secret} in plaintext`)
      }
      // Loss of custody must refuse the registry, never silently start a
      // configured server with its credentials removed.
      const unavailable = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: null })
      assert.equal(unavailable.policyRefusal, "plugin_policy_unreadable")
      await rm(path.join(root, "harness-private", "plugin-secrets.json"))
      const missing = await readCodevalancheDesktopPluginRegistry(env, deps)
      assert.equal(missing.policyRefusal, "plugin_policy_unreadable", "missing ciphertext must not launch inert placeholders")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
