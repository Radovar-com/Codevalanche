/**
 * S1 — connector sign-ins and MCP secret values are encrypted at rest on
 * Windows with the custody the model API keys use (OSCrypt v10 under the
 * DPAPI-wrapped key in `<userData>/Local State`, or a raw DPAPI blob where a
 * profile has no `Local State` yet), and a plaintext file an older build wrote
 * is migrated without ever losing a value.
 *
 * The Windows cases run against the REAL DPAPI (Windows PowerShell
 * ProtectedData, CurrentUser). Other hosts simulate only the DPAPI boundary;
 * the real stores, migration, AES-GCM and read-back verification still run.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile, type FileHandle } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  readCodevalancheConnectorStore,
  updateCodevalancheConnectorStore,
  type CodevalancheConnectorRecord,
} from "../../lib/desktop/codevalancheDesktopConnectorStore.ts"
import {
  createCodevalancheDesktopUserMcpPluginEntry,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  readCodevalancheDesktopPluginRegistry,
  upsertCodevalancheDesktopPluginEntry,
  writeCodevalancheDesktopPluginRegistry,
} from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import {
  createCodevalancheOsCryptSecretProtector,
  createCodevalanchePowerShellDpapiBatch,
  resolveCodevalancheSecretProtector,
  type CodevalancheSecretProtector,
  type CodevalancheDpapiBatch,
} from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"

const IS_WINDOWS = process.platform === "win32"
// Native Windows keeps the real default protector. Simulation is test-only.
function dpapiForHost(): CodevalancheDpapiBatch {
  if (IS_WINDOWS) return createCodevalanchePowerShellDpapiBatch()
  const key = randomBytes(32)
  return async (mode, values) => values.map(value => {
    if (mode === "protect") {
      const nonce = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    }
    if (value.length < 28) return Buffer.alloc(0)
    try {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12))
      cipher.setAuthTag(value.subarray(-16))
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
    } catch { return Buffer.alloc(0) }
  })
}
const simulatedProtectors = new Map<string, CodevalancheSecretProtector>()
function protectorForHost(root: string): CodevalancheSecretProtector | undefined {
  if (IS_WINDOWS) return undefined
  let protector = simulatedProtectors.get(root)
  if (!protector) {
    protector = createCodevalancheOsCryptSecretProtector({ userDataDir: root, dpapi: dpapiForHost() })
    simulatedProtectors.set(root, protector)
  }
  return protector
}
const ACCESS = "s1-access-token-value-0123456789"
const REFRESH = "s1-refresh-token-value-9876543210"
const CLIENT_SECRET = "s1-client-secret-value-abcdef"
const ENV_TOKEN = "s1-mcp-env-token-value"
const HEADER_TOKEN = "Bearer s1-mcp-header-token-value"
const NOW = "2026-10-15T17:00:00.000Z"

test("a corrupt raw DPAPI encryption cannot pass read-back verification or replace a usable store", async () => {
  await withProfile(async root => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const original = plaintextConnectorFile()
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), original)
    const broken = createCodevalancheOsCryptSecretProtector({ userDataDir: root,
      // Simulates a damaged/truncated ciphertext crossing the DPAPI process
      // boundary. It must actually be decrypted before it can replace data.
      dpapi: async (mode, values) => values.map((_value, index) => mode === "protect" ? Buffer.from(`corrupt ciphertext ${index}`) : Buffer.alloc(0)),
    })
    const written = await updateCodevalancheConnectorStore(records => {
      records.c1 = { ...records.c1!, accessToken: "replacement-synthetic-token" }
    }, { env, secretProtector: broken })
    assert.deepEqual(written, { ok: false, reason: "write_failed" })
    assert.equal(await readFile(connectorPath(root), "utf8"), original)
  })
})

async function withProfile(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-s1-secrets-"))
  try {
    await run(root)
  } finally {
    simulatedProtectors.delete(root)
    await rm(root, { recursive: true, force: true })
  }
}

test("an unavailable macOS native protector cannot replace a readable connector store", async () => {
  await withProfile(async root => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const original = plaintextConnectorFile()
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), original)
    const secretProtector = resolveCodevalancheSecretProtector(env, "darwin")
    const written = await updateCodevalancheConnectorStore(records => {
      records.c1 = { ...records.c1!, accessToken: "replacement-fixture" }
    }, { env, secretProtector })
    assert.deepEqual(written, { ok: false, reason: "write_failed" })
    assert.equal(await readFile(connectorPath(root), "utf8"), original)
  })
})

function connectorPath(root: string): string {
  return path.join(root, "harness-private", "connector-tokens.json")
}

function pluginSecretsPath(root: string): string {
  return path.join(root, "harness-private", "plugin-secrets.json")
}

function record(): CodevalancheConnectorRecord {
  return {
    connectorId: "c1",
    entryId: "e1",
    resourceUrl: "https://mcp.example.invalid/mcp",
    resource: "https://mcp.example.invalid/mcp",
    issuer: "https://auth.example.invalid",
    tokenEndpoint: "https://auth.example.invalid/token",
    revocationEndpoint: null,
    clientId: "client-1",
    clientSecret: CLIENT_SECRET,
    tokenEndpointAuthMethod: "client_secret_post",
    scopes: ["read"],
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expiresAt: null,
    accountLabel: "someone",
    connectedAt: NOW,
    updatedAt: NOW,
    state: "connected",
  }
}

function plaintextConnectorFile(): string {
  return `${JSON.stringify({ format: "codevalanche.connector-tokens/1", connectors: { c1: record() } }, null, 2)}\n`
}

function assertNoConnectorPlaintext(raw: string): void {
  assert.doesNotMatch(raw, new RegExp(ACCESS, "u"), "the access token is readable in the file")
  assert.doesNotMatch(raw, new RegExp(REFRESH, "u"), "the refresh token is readable in the file")
  assert.doesNotMatch(raw, new RegExp(CLIENT_SECRET, "u"), "the client secret is readable in the file")
}

function registryDocument() {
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

function mcpValues(document: Awaited<ReturnType<typeof readCodevalancheDesktopPluginRegistry>>["document"]): string[] {
  const values: string[] = []
  for (const entry of document.entries) {
    const mcp = entry.mcp
    if (!mcp) continue
    values.push(...Object.values(mcp.type === "http" ? mcp.headers : mcp.env))
  }
  return values.sort()
}

/** A protector that always fails to decrypt: a profile from another Windows user. */
const FOREIGN_PROTECTOR: CodevalancheSecretProtector = {
  protect: async () => {
    throw new Error("unused")
  },
  unprotect: async () => {
    throw new Error("secret_at_rest_value_unreadable")
  },
}

// ---------------------------------------------------------------------------
// Platform default
// ---------------------------------------------------------------------------

test("the default protector uses DPAPI on Windows and native custody on Mac and Linux", () => {
  assert.notEqual(resolveCodevalancheSecretProtector({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/profile" }, "linux"), null)
  assert.notEqual(resolveCodevalancheSecretProtector({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.resolve("profile-fixture") }, "darwin"), null)
  assert.equal(resolveCodevalancheSecretProtector({}, "win32"), null)
  assert.equal(resolveCodevalancheSecretProtector({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: "relative-profile" }, "win32"), null)
  assert.notEqual(resolveCodevalancheSecretProtector({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.resolve("protector-profile") }, "win32"), null)
})

test("an explicitly disabled protector keeps the legacy plaintext form", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await updateCodevalancheConnectorStore((records) => {
      records.c1 = record()
    }, { env, secretProtector: null })
    assert.equal(written.ok, true)
    assert.match(await readFile(connectorPath(root), "utf8"), new RegExp(ACCESS, "u"))
    const read = await readCodevalancheConnectorStore({ env, secretProtector: null })
    assert.equal(read.ok && read.records.c1?.accessToken, ACCESS)
  })
})

// ---------------------------------------------------------------------------
// Connector tokens
// ---------------------------------------------------------------------------

test("a connector sign-in is written encrypted at rest and reads back whole", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await updateCodevalancheConnectorStore((records) => {
      records.c1 = record()
    }, { env, secretProtector: protectorForHost(root) })
    assert.equal(written.ok, true)
    const raw = await readFile(connectorPath(root), "utf8")
    assertNoConnectorPlaintext(raw)
    assert.match(raw, /"encryptedBase64"/u)
    // Non-secret fields stay legible (the UI and older builds read them).
    assert.match(raw, /"clientId": "client-1"/u)

    const read = await readCodevalancheConnectorStore({ env, secretProtector: protectorForHost(root) })
    assert.equal(read.ok, true)
    if (!read.ok) return
    assert.equal(read.records.c1?.accessToken, ACCESS)
    assert.equal(read.records.c1?.refreshToken, REFRESH)
    assert.equal(read.records.c1?.clientSecret, CLIENT_SECRET)
    assert.equal(read.records.c1?.state, "connected")
  })
})

test("a plaintext connector store an older build wrote is read, then rewritten encrypted", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), plaintextConnectorFile(), "utf8")

    const first = await readCodevalancheConnectorStore({ env, secretProtector: protectorForHost(root) })
    assert.equal(first.ok && first.records.c1?.accessToken, ACCESS)
    const migrated = await readFile(connectorPath(root), "utf8")
    assertNoConnectorPlaintext(migrated)

    const second = await readCodevalancheConnectorStore({ env, secretProtector: protectorForHost(root) })
    assert.equal(second.ok && second.records.c1?.refreshToken, REFRESH)
    assert.equal(second.ok && second.records.c1?.clientSecret, CLIENT_SECRET)
  })
})

test("a migration that crashes before the replace leaves the plaintext store readable, and the next read finishes it", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), plaintextConnectorFile(), "utf8")

    const crashed = await readCodevalancheConnectorStore({
      env,
      secretProtector: protectorForHost(root),
      writeText: async () => {
        throw new Error("simulated crash before rename")
      },
    })
    assert.equal(crashed.ok && crashed.records.c1?.accessToken, ACCESS, "the token was lost by a failed migration")
    assert.equal(await readFile(connectorPath(root), "utf8"), plaintextConnectorFile(), "a failed migration changed the file")

    const finished = await readCodevalancheConnectorStore({ env, secretProtector: protectorForHost(root) })
    assert.equal(finished.ok && finished.records.c1?.accessToken, ACCESS)
    assertNoConnectorPlaintext(await readFile(connectorPath(root), "utf8"))
  })
})

test("a sealed value this process cannot decrypt is unreadable, never signed out, and is not overwritten", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const sealed = `${JSON.stringify({
      format: "codevalanche.connector-tokens/1",
      connectors: { c1: { ...record(), accessToken: { encryptedBase64: "AQAAAA==" }, refreshToken: null, clientSecret: null } },
    }, null, 2)}\n`
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), sealed, "utf8")

    const read = await readCodevalancheConnectorStore({ env, secretProtector: FOREIGN_PROTECTOR })
    assert.deepEqual(read, { ok: false, reason: "unreadable" })
    // No protector at all (a copied profile read off Windows): same answer.
    assert.deepEqual(await readCodevalancheConnectorStore({ env, secretProtector: null }), { ok: false, reason: "unreadable" })

    const update = await updateCodevalancheConnectorStore((records) => {
      delete records.c1
    }, { env, secretProtector: FOREIGN_PROTECTOR })
    assert.deepEqual(update, { ok: false, reason: "unreadable" })
    assert.equal(await readFile(connectorPath(root), "utf8"), sealed)
  })
})

// ---------------------------------------------------------------------------
// The model keys' format: OSCrypt v10 under the Local State key
// ---------------------------------------------------------------------------

test("with a Local State key the value is the model keys' OSCrypt v10 blob, decryptable with that key alone", async () => {
  await withProfile(async (root) => {
    const key = randomBytes(32)
    const dpapi = dpapiForHost()
    const [wrapped] = await dpapi("protect", [key])
    await writeFile(path.join(root, "Local State"), JSON.stringify({
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from("DPAPI", "latin1"), wrapped!]).toString("base64") },
    }), "utf8")
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await updateCodevalancheConnectorStore((records) => {
      records.c1 = record()
    }, { env, secretProtector: createCodevalancheOsCryptSecretProtector({ userDataDir: root, dpapi }) })
    assert.equal(written.ok, true)

    const raw = JSON.parse(await readFile(connectorPath(root), "utf8")) as { connectors: { c1: { accessToken: { encryptedBase64: string } } } }
    const blob = Buffer.from(raw.connectors.c1.accessToken.encryptedBase64, "base64")
    // secrets_custody.rs: "v10" ++ nonce[12] ++ AES-256-GCM(ciphertext ++ tag[16]).
    assert.equal(blob.subarray(0, 3).toString("latin1"), "v10")
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15))
    decipher.setAuthTag(blob.subarray(blob.length - 16))
    const clear = Buffer.concat([decipher.update(blob.subarray(15, blob.length - 16)), decipher.final()]).toString("utf8")
    assert.equal(clear, ACCESS)

    // A fresh process (new protector) reads it through the default path too.
    const read = await readCodevalancheConnectorStore({ env, secretProtector: createCodevalancheOsCryptSecretProtector({ userDataDir: root, dpapi }) })
    assert.equal(read.ok && read.records.c1?.accessToken, ACCESS)
  })
})

// ---------------------------------------------------------------------------
// MCP secret values
// ---------------------------------------------------------------------------

test("MCP secret values are written encrypted in the private file and read back whole", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await writeCodevalancheDesktopPluginRegistry(registryDocument(), env, { secretProtector: protectorForHost(root) })
    assert.equal(written.ok, true)
    const raw = await readFile(pluginSecretsPath(root), "utf8")
    assert.doesNotMatch(raw, /s1-mcp-env-token-value/u, "an MCP env value is readable in the private file")
    assert.doesNotMatch(raw, /s1-mcp-header-token-value/u, "an MCP header value is readable in the private file")
    assert.match(raw, /"API_TOKEN": \{/u)

    const read = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: protectorForHost(root) })
    assert.equal(read.policyRefusal, null)
    assert.deepEqual(mcpValues(read.document), [HEADER_TOKEN, ENV_TOKEN].sort())
  })
})

test("a plaintext private file an older build wrote is migrated, and a crashed migration loses nothing", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    // The pre-S1 layout: names in the open file, values in plaintext privately.
    const written = await writeCodevalancheDesktopPluginRegistry(registryDocument(), env, { secretProtector: null })
    assert.equal(written.ok, true)
    const legacy = await readFile(pluginSecretsPath(root), "utf8")
    assert.match(legacy, /s1-mcp-env-token-value/u)

    const crashed = await readCodevalancheDesktopPluginRegistry(env, {
      secretProtector: protectorForHost(root),
      writeText: async () => {
        throw new Error("simulated crash before rename")
      },
    })
    assert.equal(crashed.policyRefusal, null)
    assert.deepEqual(mcpValues(crashed.document), [HEADER_TOKEN, ENV_TOKEN].sort(), "a failed migration lost a value")
    assert.equal(await readFile(pluginSecretsPath(root), "utf8"), legacy, "a failed migration changed the file")

    const migrated = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: protectorForHost(root) })
    assert.deepEqual(mcpValues(migrated.document), [HEADER_TOKEN, ENV_TOKEN].sort())
    const raw = await readFile(pluginSecretsPath(root), "utf8")
    assert.doesNotMatch(raw, /s1-mcp-env-token-value/u)
    assert.doesNotMatch(raw, /s1-mcp-header-token-value/u)

    const again = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: protectorForHost(root) })
    assert.deepEqual(mcpValues(again.document), [HEADER_TOKEN, ENV_TOKEN].sort())
  })
})

test("an MCP value this process cannot decrypt fails the registry closed and leaves the file alone", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await writeCodevalancheDesktopPluginRegistry(registryDocument(), env, { secretProtector: null })
    assert.equal(written.ok, true)
    const raw = JSON.parse(await readFile(pluginSecretsPath(root), "utf8")) as { entries: Record<string, { env: Record<string, unknown> }> }
    for (const entry of Object.values(raw.entries)) {
      for (const name of Object.keys(entry.env)) entry.env[name] = { encryptedBase64: "AQAAAA==" }
    }
    const sealed = `${JSON.stringify(raw, null, 2)}\n`
    await writeFile(pluginSecretsPath(root), sealed, "utf8")

    const read = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: FOREIGN_PROTECTOR })
    assert.equal(read.policyRefusal, "plugin_policy_unreadable")
    assert.equal(await readFile(pluginSecretsPath(root), "utf8"), sealed)
  })
})

// ---------------------------------------------------------------------------
// Fix round (15 oct): concurrency, DPAPI back-off, per-connector lockout
// ---------------------------------------------------------------------------

/** A reversible stand-in for DPAPI whose `protect` can be held at a gate. */
function gatedProtector(gate?: Promise<void>): CodevalancheSecretProtector {
  return {
    protect: async (plaintexts) => {
      if (gate) await gate
      return plaintexts.map((plaintext) => Buffer.from(`sealed:${plaintext}`, "utf8").toString("base64"))
    },
    unprotect: async (blobs) => blobs.map((blob) => {
      const clear = Buffer.from(blob, "base64").toString("utf8")
      if (!clear.startsWith("sealed:")) throw new Error("secret_at_rest_value_unreadable")
      return clear.slice("sealed:".length)
    }),
  }
}

test("an MCP save that lands while the at-rest migration waits on DPAPI is never overwritten by it", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const written = await writeCodevalancheDesktopPluginRegistry(registryDocument(), env, { secretProtector: null })
    assert.equal(written.ok, true)

    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    // A read finds the plaintext private file and starts migrating it; its
    // DPAPI call is slow.
    const migrating = readCodevalancheDesktopPluginRegistry(env, { secretProtector: gatedProtector(gate) })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // Meanwhile the user saves a changed token and a new server.
    const before = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: null })
    let next = before.document
    for (const entry of next.entries) {
      if (entry.mcp?.type === "stdio") {
        next = upsertCodevalancheDesktopPluginEntry(next, { ...entry, mcp: { ...entry.mcp, env: { API_TOKEN: "s1-new-token" } } })
      }
    }
    next = upsertCodevalancheDesktopPluginEntry(next, createCodevalancheDesktopUserMcpPluginEntry({
      name: "Added later",
      transport: { type: "http", url: "https://added.example.invalid/mcp", headers: { Authorization: "Bearer s1-new-server-token" } },
      now: NOW,
    })!)
    const saved = await writeCodevalancheDesktopPluginRegistry(next, env, { secretProtector: gatedProtector() })
    assert.equal(saved.ok, true)

    open()
    await migrating

    const after = await readCodevalancheDesktopPluginRegistry(env, { secretProtector: gatedProtector() })
    assert.equal(after.policyRefusal, null)
    assert.deepEqual(mcpValues(after.document), ["Bearer s1-new-server-token", HEADER_TOKEN, "s1-new-token"].sort(),
      "the migration replaced the newer save with the values it read first")
  })
})

test("a failed DPAPI call is not retried by every read, and a stuck one does not stall the reads behind it", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), plaintextConnectorFile(), "utf8")

    // DPAPI that fails after a while (PowerShell blocked, then timed out).
    let failingCalls = 0
    const failing = createCodevalancheOsCryptSecretProtector({
      userDataDir: root,
      dpapi: async () => {
        failingCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 300))
        throw new Error("powershell timed out")
      },
    })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = Date.now()
      const read = await readCodevalancheConnectorStore({ env, secretProtector: failing })
      assert.equal(read.ok, true, "a plaintext store stays readable when DPAPI fails")
      if (attempt > 0) assert.ok(Date.now() - started < 200, `read ${attempt + 1} waited on DPAPI again`)
    }
    assert.equal(failingCalls, 1, "every read started a new PowerShell after a failure")
    assert.equal(await readFile(connectorPath(root), "utf8"), plaintextConnectorFile())

    // DPAPI that hangs: once one call is stuck, later reads do not each wait on
    // (and start) another stuck PowerShell.
    let hungCalls = 0
    let release!: () => void
    const hang = new Promise<void>((resolve) => {
      release = resolve
    })
    const hung = createCodevalancheOsCryptSecretProtector({
      userDataDir: root,
      slowCallMs: 50,
      dpapi: async () => {
        hungCalls += 1
        await hang
        throw new Error("powershell timed out")
      },
    })
    const first = readCodevalancheConnectorStore({ env, secretProtector: hung })
    await new Promise((resolve) => setTimeout(resolve, 120))
    const started = Date.now()
    const second = await readCodevalancheConnectorStore({ env, secretProtector: hung })
    assert.equal(second.ok, true)
    assert.ok(Date.now() - started < 200, "a read queued behind a stuck DPAPI call")
    assert.equal(hungCalls, 1)
    release()
    assert.equal((await first).ok, true)
  })
})

test("one connector value this account cannot decrypt signs only that connector out; sign-in and disconnect still work", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    // The real DPAPI, with no Local State: raw blobs, as on a fresh profile.
    const protector = createCodevalancheOsCryptSecretProtector({ userDataDir: root, dpapi: dpapiForHost() })
    const other: CodevalancheConnectorRecord = { ...record(), connectorId: "c2", entryId: "e2", accessToken: "s1-c2-access", refreshToken: "s1-c2-refresh", clientSecret: null }
    const seeded = await updateCodevalancheConnectorStore((records) => {
      records.c1 = record()
      records.c2 = other
    }, { env, secretProtector: protector })
    assert.equal(seeded.ok, true)
    // c1's access token becomes a blob another Windows account sealed.
    const file = JSON.parse(await readFile(connectorPath(root), "utf8")) as { connectors: Record<string, Record<string, unknown>> }
    file.connectors.c1!.accessToken = { encryptedBase64: "AQAAAA==" }
    await writeFile(connectorPath(root), `${JSON.stringify(file, null, 2)}\n`, "utf8")

    const read = await readCodevalancheConnectorStore({ env, secretProtector: protector })
    assert.equal(read.ok, true, "one undecryptable value made the whole connector store unreadable")
    if (!read.ok) return
    assert.equal(read.records.c1?.accessToken, null)
    assert.equal(read.records.c2?.accessToken, "s1-c2-access", "another connector lost its token")
    assert.equal(read.records.c2?.refreshToken, "s1-c2-refresh")
    assert.equal(read.records.c2?.state, "connected")

    // Signing in to a third connector still works, and keeps c2.
    const signedIn = await updateCodevalancheConnectorStore((records) => {
      records.c3 = { ...record(), connectorId: "c3", entryId: "e3", accessToken: "s1-c3-access", refreshToken: null, clientSecret: null }
    }, { env, secretProtector: protector })
    assert.equal(signedIn.ok, true)
    // Disconnecting the broken connector works.
    const disconnected = await updateCodevalancheConnectorStore((records) => {
      delete records.c1
    }, { env, secretProtector: protector })
    assert.equal(disconnected.ok, true)
    const after = await readCodevalancheConnectorStore({ env, secretProtector: protector })
    assert.equal(after.ok, true)
    if (!after.ok) return
    assert.equal(after.records.c1, undefined)
    assert.equal(after.records.c2?.accessToken, "s1-c2-access")
    assert.equal(after.records.c3?.accessToken, "s1-c3-access")
    assertNoConnectorPlaintext(await readFile(connectorPath(root), "utf8"))
  })
})

test("a DPAPI outage is still not mistaken for an undecryptable value: the store stays unreadable and untouched", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const sealed = `${JSON.stringify({
      format: "codevalanche.connector-tokens/1",
      connectors: { c1: { ...record(), accessToken: { encryptedBase64: "AQAAAA==" }, refreshToken: null, clientSecret: null } },
    }, null, 2)}\n`
    await mkdir(path.dirname(connectorPath(root)), { recursive: true })
    await writeFile(connectorPath(root), sealed, "utf8")
    const down = createCodevalancheOsCryptSecretProtector({
      userDataDir: root,
      dpapi: async () => {
        throw new Error("secret_at_rest_dpapi_timeout")
      },
    })
    assert.deepEqual(await readCodevalancheConnectorStore({ env, secretProtector: down }), { ok: false, reason: "unreadable" })
    const update = await updateCodevalancheConnectorStore((records) => {
      records.c2 = { ...record(), connectorId: "c2" }
    }, { env, secretProtector: down })
    assert.deepEqual(update, { ok: false, reason: "unreadable" })
    assert.equal(await readFile(connectorPath(root), "utf8"), sealed)
  })
})

/**
 * The inodes of the regular files flushed (`FileHandle.sync`) while `run` ran.
 * A file renamed into place keeps its temporary file's inode, so a store whose
 * inode is here had its bytes on disk before it replaced the old one.
 */
async function flushedFiles(run: () => Promise<void>): Promise<Set<bigint>> {
  const probe = await open(import.meta.filename, "r")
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

test("a connector sign-in reaches the disk before it replaces the store", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const flushed = await flushedFiles(async () => {
      const written = await updateCodevalancheConnectorStore((records) => {
        records.c1 = record()
      }, { env, secretProtector: null })
      assert.equal(written.ok, true)
    })
    assert.ok(flushed.has((await stat(connectorPath(root), { bigint: true })).ino), "the store was renamed into place before its bytes were flushed")
  })
})

test("a torn connector store is kept aside, not silently overwritten, by the next sign-in", async () => {
  await withProfile(async (root) => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
    const directory = path.dirname(connectorPath(root))
    // What a power cut can leave on NTFS: the file is there, its bytes are not.
    const torn = Buffer.alloc(512)
    await mkdir(directory, { recursive: true })
    await writeFile(connectorPath(root), torn)
    assert.deepEqual(await readCodevalancheConnectorStore({ env, secretProtector: null }), { ok: false, reason: "malformed" })

    const written = await updateCodevalancheConnectorStore((records) => {
      records.c1 = record()
    }, { env, secretProtector: null })
    assert.equal(written.ok, true)
    const read = await readCodevalancheConnectorStore({ env, secretProtector: null })
    assert.equal(read.ok && read.records.c1?.refreshToken, REFRESH)

    const kept = (await readdir(directory)).filter((name) => name.startsWith("connector-tokens.json.corrupt-"))
    assert.equal(kept.length, 1, "the damaged store was overwritten instead of kept")
    assert.deepEqual(await readFile(path.join(directory, kept[0]!)), torn)
    assert.deepEqual((await readdir(directory)).sort(), ["connector-tokens.json", kept[0]!].sort(), "a temporary file was left behind")
  })
})
