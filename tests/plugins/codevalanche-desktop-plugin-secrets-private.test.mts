/**
 * Audit B, D7 — imported and user-entered MCP secrets must not sit in a file
 * other local accounts can read.
 *
 * `plugins-registry.json` lives in the profile ROOT beside settings.json, which
 * inherits `CodexSandboxUsers:(RX)` on a machine with the Codex sandbox, and
 * the `0o600` mode its writer passed is ignored on Windows. The values of MCP
 * `env` blocks and HTTP headers therefore move to
 * `<profile>/harness-private/plugin-secrets.json`, a directory the shell makes
 * owner-only at boot; the open file keeps only the names.
 *
 * The filesystem, registry and launch projections are real. Only the OS custody
 * boundary is simulated, through the existing public secretProtector option.
 * These cases do not claim that DPAPI, Keychain or Secret Service ran here;
 * actual native acceptance is recorded separately in the ASTRA-122 audit.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { mkdtemp, open as openFileHandle, readFile, rm, stat, writeFile, type FileHandle } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
  createCodevalancheDesktopUserMcpPluginEntry,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  projectCodevalancheDesktopPluginLaunch,
  readCodevalancheDesktopPluginRegistry,
  removeCodevalancheDesktopPluginEntry,
  upsertCodevalancheDesktopPluginEntry,
  writeCodevalancheDesktopPluginRegistry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { openCodevalancheDesktopPluginSecrets } from "../../lib/desktop/plugins/codevalancheDesktopPluginSecrets.ts"
import {
  createCodevalancheOsCryptSecretProtector,
  resolveCodevalancheSecretProtector,
  type CodevalancheSecretProtector,
} from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"
import { createCodevalancheNativeSecretProtector } from "../../lib/desktop/platform/codevalancheNativeSecretProtector.ts"

const NOW = "2026-09-23T08:00:00.000Z"
const ENV_TOKEN = "lane-p-env-token-value"
const HEADER_TOKEN = "Bearer lane-p-header-token-value"
type FixturePlatform = "win32" | "darwin" | "linux"

function createTestProtector(root: string, platform: FixturePlatform): CodevalancheSecretProtector {
  const key = randomBytes(32)
  const seal = (value: Buffer) => {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
  }
  const open = (value: Buffer) => {
    const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12))
    cipher.setAuthTag(value.subarray(-16))
    return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
  }
  return platform === "win32"
    ? createCodevalancheOsCryptSecretProtector({ userDataDir: root,
      dpapi: async (mode, values) => values.map(value => mode === "protect" ? seal(value) : open(value)),
    })
    : createCodevalancheNativeSecretProtector({ userDataDir: root,
      run: async request => request.payload.map(value => {
        if (request.operation === "secretProtect") return seal(Buffer.from(value)).toString("base64")
        try { return open(Buffer.from(value, "base64")).toString("utf8") }
        catch (error) {
          if (request.operation === "secretUnprotectEach") return null
          throw error
        }
      }),
    })
}

async function withProfile(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-plugin-secrets-"))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function openRegistryPath(root: string): string {
  return path.join(root, "plugins-registry.json")
}

function privateSecretsPath(root: string): string {
  return path.join(root, "harness-private", "plugin-secrets.json")
}

/**
 * Open with the same fixture protector passed to the real registry. Every
 * platform must keep values encrypted in the private file's raw bytes.
 */
async function readPrivateSecretValues(root: string, protector: CodevalancheSecretProtector): Promise<string> {
  const raw = await readFile(privateSecretsPath(root), "utf8")
  assert.match(raw, /"encryptedBase64"/u)
  assert.doesNotMatch(raw, new RegExp(ENV_TOKEN, "u"), "a value sits in the private file in the clear")
  assert.doesNotMatch(raw, /lane-p-header-token-value/u, "a value sits in the private file in the clear")
  const opened = await openCodevalancheDesktopPluginSecrets(raw, protector)
  assert.equal(opened.ok, true)
  return JSON.stringify(opened.ok ? opened.secrets : null)
}

function documentWithSecrets() {
  let document = createDefaultCodevalancheDesktopPluginRegistryDocument()
  document = upsertCodevalancheDesktopPluginEntry(document, createCodevalancheDesktopUserMcpPluginEntry({
    name: "Local tools",
    transport: { type: "stdio", command: "C:\\tools\\mcp.exe", args: ["--serve"], env: { API_TOKEN: ENV_TOKEN } },
    now: NOW,
  })!)
  document = upsertCodevalancheDesktopPluginEntry(document, createCodevalancheDesktopUserMcpPluginEntry({
    name: "Hosted",
    transport: { type: "http", url: "https://mcp.example.invalid/mcp", headers: { Authorization: HEADER_TOKEN } },
    now: NOW,
  })!)
  return document
}

for (const platform of ["win32", "darwin", "linux"] as const) {
  test(`${platform}: a written registry keeps secret VALUES out of the open file and in the private directory, and reads back whole`, async () => {
    await withProfile(async (root) => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const deps = { secretProtector: createTestProtector(root, platform) }
      const written = await writeCodevalancheDesktopPluginRegistry(documentWithSecrets(), env, deps)
      assert.equal(written.ok, true)

      const open = await readFile(openRegistryPath(root), "utf8")
      assert.doesNotMatch(open, new RegExp(ENV_TOKEN, "u"), "an env value is in the file other accounts can read")
      assert.doesNotMatch(open, /lane-p-header-token-value/u, "a header value is in the file other accounts can read")
      // The shape survives: the NAMES are not secret and the UI lists them.
      assert.match(open, /"API_TOKEN": ""/u)
      assert.match(open, /"Authorization": ""/u)

      const secrets = await readPrivateSecretValues(root, deps.secretProtector)
      assert.match(secrets, new RegExp(ENV_TOKEN, "u"))
      assert.match(secrets, /lane-p-header-token-value/u)
      if (process.platform !== "win32") {
        assert.equal((await stat(privateSecretsPath(root))).mode & 0o777, 0o600)
        assert.equal((await stat(path.dirname(privateSecretsPath(root)))).mode & 0o777, 0o700)
      }

      // Every consumer still sees the definition it had: the launch carries the
      // real values (Claude's per-run mcp.json, Codex's environment block).
      const read = await readCodevalancheDesktopPluginRegistry(env, deps)
      assert.equal(read.policyRefusal, null)
      const claude = projectCodevalancheDesktopPluginLaunch({ document: read.document, workspaceId: null, harness: "claude-code" })
      assert.deepEqual(claude.mcpServers["Local tools"], { command: "C:\\tools\\mcp.exe", args: ["--serve"], env: { API_TOKEN: ENV_TOKEN } })
      assert.deepEqual(claude.mcpServers.Hosted, { type: "http", url: "https://mcp.example.invalid/mcp", headers: { Authorization: HEADER_TOKEN } })
      const codex = projectCodevalancheDesktopPluginLaunch({ document: read.document, workspaceId: null, harness: "codex" })
      assert.equal(codex.codexSecretEnv.API_TOKEN, ENV_TOKEN)
      assert.ok(Object.values(codex.codexSecretEnv).includes(HEADER_TOKEN))
    })
  })

  test(`${platform}: a registry an older build wrote with values in the open is migrated on its first read`, async () => {
    await withProfile(async (root) => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const deps = { secretProtector: createTestProtector(root, platform) }
      // Exactly what the previous writer produced: values in plain text.
      await writeFile(openRegistryPath(root), JSON.stringify({
        format: CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
        entries: [{
          id: "mcp:codex:vercel", kind: "mcp", name: "vercel", nativeKey: "vercel", origin: "codex", enabled: true,
          harnesses: ["claude-code", "codex"],
          mcp: { type: "stdio", command: "npx", args: ["vercel-mcp"], env: { VERCEL_TOKEN: ENV_TOKEN } },
        }],
        workspaceOverrides: {},
        claudeMcpAuthority: false,
        imports: { claudeCode: null, codex: NOW },
      }), "utf8")

      const read = await readCodevalancheDesktopPluginRegistry(env, deps)
      assert.equal(read.policyRefusal, null)
      const vercel = read.document.entries.find((entry) => entry.id === "mcp:codex:vercel")!
      assert.deepEqual(vercel.mcp, { type: "stdio", command: "npx", args: ["vercel-mcp"], env: { VERCEL_TOKEN: ENV_TOKEN } }, "the read answers with the value")

      const open = await readFile(openRegistryPath(root), "utf8")
      assert.doesNotMatch(open, new RegExp(ENV_TOKEN, "u"), "the read left the value in the open file")
      assert.match(open, /"VERCEL_TOKEN": ""/u)
      assert.match(await readPrivateSecretValues(root, deps.secretProtector), new RegExp(ENV_TOKEN, "u"))

      // And a second read, from the migrated pair, is the same document.
      const again = await readCodevalancheDesktopPluginRegistry(env, deps)
      assert.deepEqual(again.document.entries.find((entry) => entry.id === "mcp:codex:vercel")!.mcp, vercel.mcp)
    })
  })

  test(`${platform}: removing the last entry with a secret removes its value from the private store too`, async () => {
    await withProfile(async (root) => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const deps = { secretProtector: createTestProtector(root, platform) }
      let document = documentWithSecrets()
      assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, deps)).ok, true)
      document = removeCodevalancheDesktopPluginEntry(document, "mcp:user:local-tools")!
      assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, deps)).ok, true)
      const secrets = await readPrivateSecretValues(root, deps.secretProtector)
      assert.doesNotMatch(secrets, new RegExp(ENV_TOKEN, "u"), "a removed server's token outlived it")
      assert.match(secrets, /lane-p-header-token-value/u)

      document = removeCodevalancheDesktopPluginEntry(document, "mcp:user:hosted")!
      assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, deps)).ok, true)
      await assert.rejects(readFile(privateSecretsPath(root), "utf8"), "nothing secret is left, so no secrets file is left")
    })
  })

  test(`${platform}: a private store that is not ours refuses the policy instead of launching servers without their credentials`, async () => {
    await withProfile(async (root) => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const deps = { secretProtector: createTestProtector(root, platform) }
      assert.equal((await writeCodevalancheDesktopPluginRegistry(documentWithSecrets(), env, deps)).ok, true)
      await writeFile(privateSecretsPath(root), "{ not json", "utf8")
      const read = await readCodevalancheDesktopPluginRegistry(env, deps)
      assert.equal(read.policyRefusal, "plugin_policy_malformed")
      assert.deepEqual(read.document.entries, [])
    })
  })

  test(`${platform}: with settings at a legacy location, the values still go to the profile's hardened directory`, async () => {
    await withProfile(async (root) => {
      // The shell sets CODEVALANCHE_DESKTOP_SETTINGS_PATH only for a profile whose
      // settings live somewhere other than <profile>/settings.json; the registry
      // follows settings.json, but the directory the shell hardens is the
      // profile's own harness-private.
      const legacy = path.join(root, "legacy-settings")
      const deps = { secretProtector: createTestProtector(root, platform) }
      const env = {
        CODEVALANCHE_DESKTOP_USER_DATA_DIR: root,
        CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(legacy, "settings.json"),
      }
      assert.equal((await writeCodevalancheDesktopPluginRegistry(documentWithSecrets(), env, deps)).ok, true)
      assert.doesNotMatch(await readFile(path.join(legacy, "plugins-registry.json"), "utf8"), new RegExp(ENV_TOKEN, "u"))
      assert.match(await readPrivateSecretValues(root, deps.secretProtector), new RegExp(ENV_TOKEN, "u"))
      await assert.rejects(readFile(path.join(legacy, "harness-private", "plugin-secrets.json"), "utf8"), "the values went beside the legacy settings")
      const read = await readCodevalancheDesktopPluginRegistry(env, deps)
      const local = read.document.entries.find((entry) => entry.id === "mcp:user:local-tools")!
      assert.deepEqual(local.mcp, { type: "stdio", command: "C:\\tools\\mcp.exe", args: ["--serve"], env: { API_TOKEN: ENV_TOKEN } })
    })
  })
}

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform}: default custody without its packaged helper refuses a fresh save without writing plaintext`, async () => {
    await withProfile(async root => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const secretProtector = resolveCodevalancheSecretProtector(env, platform)
      assert.ok(secretProtector, "unavailable native custody must not resolve to plaintext storage")
      assert.deepEqual(await writeCodevalancheDesktopPluginRegistry(documentWithSecrets(), env, { secretProtector }), {
        ok: false, error: "secret_at_rest_native_unavailable",
      })
      await assert.rejects(readFile(openRegistryPath(root)), { code: "ENOENT" })
      await assert.rejects(readFile(privateSecretsPath(root)), { code: "ENOENT" })
    })
  })

  test(`${platform}: unavailable default custody preserves an encrypted pair and refuses both harness launches`, async () => {
    await withProfile(async root => {
      const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
      const fixtureProtector = createTestProtector(root, platform)
      const document = documentWithSecrets()
      assert.equal((await writeCodevalancheDesktopPluginRegistry(document, env, { secretProtector: fixtureProtector })).ok, true)
      await readPrivateSecretValues(root, fixtureProtector)
      const originalRegistry = await readFile(openRegistryPath(root), "utf8")
      const originalSecrets = await readFile(privateSecretsPath(root), "utf8")
      const secretProtector = resolveCodevalancheSecretProtector(env, platform)
      assert.ok(secretProtector)
      const replacement = removeCodevalancheDesktopPluginEntry(document, "mcp:user:local-tools")!
      assert.deepEqual(await writeCodevalancheDesktopPluginRegistry(replacement, env, { secretProtector }), {
        ok: false, error: "secret_at_rest_native_unavailable",
      })
      const read = await readCodevalancheDesktopPluginRegistry(env, { secretProtector })
      assert.equal(read.policyRefusal, "plugin_policy_unreadable")
      assert.deepEqual(read.document.entries, [])
      for (const harness of ["claude-code", "codex"] as const) {
        const launch = projectCodevalancheDesktopPluginLaunch({
          document: read.document, policyRefusal: read.policyRefusal, workspaceId: null, harness,
        })
        assert.equal(launch.refusal, "plugin_policy_unreadable")
        assert.deepEqual(launch.enabledEntryIds, [])
        assert.deepEqual(launch.mcpServers, {})
        assert.deepEqual(launch.pluginDirs, [])
        assert.deepEqual(launch.codexConfigOverrides, [])
        assert.deepEqual(launch.codexSecretEnv, {})
      }
      assert.equal(await readFile(openRegistryPath(root), "utf8"), originalRegistry)
      assert.equal(await readFile(privateSecretsPath(root), "utf8"), originalSecrets)
    })
  })
}

test("the private directory is one the shell makes owner-only at boot", async () => {
  // The Rust list is the authority for which profile directories lose the
  // inherited CodexSandboxUsers entry. A secrets directory missing from it
  // would be private by name only.
  const { CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME } = await import("../../lib/desktop/plugins/codevalancheDesktopPluginSecrets.ts")
  const rust = await readFile(path.join(
    import.meta.dirname,
    "../..",
    "desktop/native/rust/codevalanche-account-credential-authority/src/profile_acl.rs",
  ), "utf8")
  const list = /pub const PRIVATE_PROFILE_DIRECTORIES: &\[&str\] = &\[([^\]]*)\]/u.exec(rust)?.[1] ?? ""
  const names = [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1])
  assert.ok(names.length > 0, "could not read PRIVATE_PROFILE_DIRECTORIES")
  assert.ok(
    names.includes(CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME),
    `${CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME} is not in ${JSON.stringify(names)}`,
  )
})

/**
 * The inodes of the regular files flushed (`FileHandle.sync`) while `run` ran.
 * A file renamed into place keeps its temporary file's inode, so a file whose
 * inode is here had its bytes on disk before it replaced the old one.
 */
async function flushedFiles(run: () => Promise<void>): Promise<Set<bigint>> {
  const probe = await openFileHandle(import.meta.filename, "r")
  const prototype = Object.getPrototypeOf(probe) as { sync: (this: FileHandle) => Promise<void> }
  await probe.close()
  const original = prototype.sync
  const flushed = new Set<bigint>()
  prototype.sync = async function (this: FileHandle) {
    const stats = await this.stat({ bigint: true })
    if (stats.isFile()) flushed.add(stats.ino)
    return original.call(this)
  }
  try {
    await run()
  } finally {
    prototype.sync = original
  }
  return flushed
}

test("both halves reach the disk before they replace the files: a power cut cannot leave a torn, refused policy", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const deps = { secretProtector: createTestProtector(root, process.platform === "win32" ? "win32" : "linux") }
    const flushed = await flushedFiles(async () => {
      assert.equal((await writeCodevalancheDesktopPluginRegistry(documentWithSecrets(), env, deps)).ok, true)
    })
    assert.ok(flushed.has((await stat(openRegistryPath(root), { bigint: true })).ino), "plugins-registry.json was renamed into place before its bytes were flushed")
    assert.ok(flushed.has((await stat(privateSecretsPath(root), { bigint: true })).ino), "plugin-secrets.json was renamed into place before its bytes were flushed")
  })
})
