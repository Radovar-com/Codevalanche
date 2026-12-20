// FN-3 oracle for the Codex thread store (`codex_threads`). Runs the REAL Node
// store, binding derivation, connection derivation and credential-scope
// fingerprints on synthetic inputs in a throwaway temp dir, and records what
// they return and the exact bytes they leave on disk.
//
//   /opt/node22/bin/node --experimental-strip-types scripts/fn3/codex-threads-oracle.mts
//
// No real account, key, login or CLI home is touched: every identity below is
// synthetic and every codexHome is a made-up absolute path that never exists.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  deriveCodevalancheDesktopCodexThreadBinding,
  lookupCodevalancheDesktopCodexThreadRecords,
  checkoutCodevalancheDesktopCodexThreadRecord,
  deleteCodevalancheDesktopCodexThreadRecord,
  readCodevalancheDesktopCodexThreadRecord,
  restoreCodevalancheDesktopCodexThreadRecord,
  updateCodevalancheDesktopCodexThreadApplicationContext,
  resolveCodevalancheDesktopCodexThreadStorePath,
  upsertCodevalancheDesktopCodexThreadRecord,
} from "../../lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts"
import { deriveCodevalancheProviderConnection } from "../../lib/ai/codevalancheProviderConnectionDerivation.ts"
import { fingerprintCodevalancheDesktopCodexCliSourceAuthority } from "../../lib/desktop/codevalancheDesktopCodexCliCredentialIdentity.ts"
import {
  codevalancheDesktopCodexCliDirectoryIdentity,
  codevalancheDesktopCodexCliFileIdentity,
} from "../../lib/desktop/codevalancheDesktopCodexCliIsolationSeal.ts"
import { captureCodevalancheDesktopRunEnvironmentCredential } from "../../lib/desktop/codevalancheDesktopRunCredentialScope.ts"

const out = new URL("../../tests/fixtures/fn3-agent-runtime/codex_threads/node.json", import.meta.url)
const owned = fs.mkdtempSync(path.join(os.tmpdir(), "codex-threads-oracle-"))

const attempt = <T>(run: () => T): { ok: T } | { error: string } => {
  try { return { ok: run() } } catch (error) { return { error: (error as Error).message } }
}
const attemptAsync = async <T>(run: () => Promise<T>): Promise<{ ok: T } | { error: string }> => {
  try { return { ok: await run() } } catch (error) { return { error: (error as Error).message } }
}

// ---------------------------------------------------------------- identities
const subscriptionScope = fingerprintCodevalancheDesktopCodexCliSourceAuthority({
  accountId: "acct-synthetic-a",
  authFile: "/synthetic/codex-home-a/auth.json",
  codexHome: "/synthetic/codex-home-a",
  codexHomeIdentity: codevalancheDesktopCodexCliDirectoryIdentity({ dev: 2049n, ino: 1234567n, mode: 16832n, birthtimeNs: 1761739200123456789n }),
  identity: codevalancheDesktopCodexCliFileIdentity({ dev: 2049n, ino: 7654321n, size: 4242n, mode: 33152n, mtimeNs: 1761739200123456789n, ctimeNs: 1761739201000000000n, birthtimeNs: 0n }),
  sha256: "ab".repeat(32),
})
const apiKeyScope = (captureCodevalancheDesktopRunEnvironmentCredential({ OPENAI_API_KEY: "sk-synthetic-not-a-key" }, "OPENAI_API_KEY") as { fingerprint: string }).fingerprint

const identities: Record<string, any> = {
  codexA: { account: { driverId: "codex", accountRef: "acct-synthetic-a", credentialScope: subscriptionScope }, modelId: "gpt-5.5", codexHome: "/synthetic/codex-home-a" },
  codexArotated: { account: { driverId: "codex", accountRef: "acct-synthetic-a", credentialScope: "rotated-scope-" + "1".repeat(20) }, modelId: "gpt-5.5", codexHome: "/synthetic/codex-home-a" },
  codexAmodel2: { account: { driverId: "codex", accountRef: "acct-synthetic-a", credentialScope: subscriptionScope }, modelId: "gpt-5.5-codex", codexHome: "/synthetic/codex-home-a" },
  codexAotherHome: { account: { driverId: "codex", accountRef: "acct-synthetic-a", credentialScope: subscriptionScope }, modelId: "gpt-5.5", codexHome: "/synthetic/codex-home-b" },
  codexB: { account: { driverId: "codex", accountRef: "acct-synthetic-b", credentialScope: "scope-b" }, modelId: "gpt-5.5", codexHome: "/synthetic/codex-home-a" },
  apiKey: { account: { driverId: "openai", accountRef: null, credentialScope: apiKeyScope }, modelId: "gpt-5.5", codexHome: "/synthetic/profile/codex-api-key-homes/" + apiKeyScope },
  apiKeyRotated: { account: { driverId: "openai", accountRef: null, credentialScope: "f".repeat(64) }, modelId: "gpt-5.5", codexHome: "/synthetic/profile/codex-api-key-homes/" + apiKeyScope },
  local: { account: { driverId: "creator-local", accountRef: null, credentialScope: "local-scope" }, modelId: " qwen3:14b ", codexHome: "/synthetic/local//engine/./home/../home/" },
  aliasDriver: { account: { driverId: " claude-cli ", accountRef: "", credentialScope: "  padded scope " }, modelId: "m x", codexHome: "  /synthetic/alias﻿" },
  unicode: { account: { driverId: "codex", accountRef: "acct-ș-\u{1F600}", credentialScope: "s" }, modelId: "model-ü", codexHome: "/synthetic/ü/home" },
  relativeHome: { account: { driverId: "codex", accountRef: "acct", credentialScope: "s" }, modelId: "m", codexHome: "relative/home" },
  unknownDriver: { account: { driverId: "nope", accountRef: "acct", credentialScope: "s" }, modelId: "m", codexHome: "/synthetic/h" },
  emptyScope: { account: { driverId: "codex", accountRef: "acct", credentialScope: " \t" }, modelId: "m", codexHome: "/synthetic/h" },
  emptyModel: { account: { driverId: "codex", accountRef: "acct", credentialScope: "s" }, modelId: "  ", codexHome: "/synthetic/h" },
}

const bindings = Object.entries(identities).map(([name, identity]) => ({
  name,
  binding: deriveCodevalancheDesktopCodexThreadBinding(identity),
}))

const connections = [
  ["codex", "acct-synthetic-a"], ["codex", null], ["openai", null], ["openai", ""], ["anthropic-cli", "x y"], ["creator-local", "ș\u{1F600}"],
].map(([driverId, accountRef]) => ({
  driverId, accountRef,
  connectionId: deriveCodevalancheProviderConnection({ driverId: driverId as any, accountRef: accountRef as any, credentialScope: "unused" }).connectionId,
}))

const credentialScopes = {
  subscription: {
    accountId: "acct-synthetic-a",
    sha256: "ab".repeat(32),
    fileIdentity: codevalancheDesktopCodexCliFileIdentity({ dev: 2049n, ino: 7654321n, size: 4242n, mode: 33152n, mtimeNs: 1761739200123456789n, ctimeNs: 1761739201000000000n, birthtimeNs: 0n }),
    directoryIdentity: codevalancheDesktopCodexCliDirectoryIdentity({ dev: 2049n, ino: 1234567n, mode: 16832n, birthtimeNs: 1761739200123456789n }),
    scope: subscriptionScope,
  },
  apiKey: { key: "sk-synthetic-not-a-key", scope: apiKeyScope },
  apiKeyEmpty: { key: "", scope: (captureCodevalancheDesktopRunEnvironmentCredential({}, "OPENAI_API_KEY") as { fingerprint: string }).fingerprint },
}

// ---------------------------------------------------------------- store paths
const pathCases = [
  { env: { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: " /x/y/../threads.json ", CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/profile" } },
  { env: { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: "relative.json", CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/profile//a/./b/" } },
  { env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "rel", LOCALAPPDATA: "/local/app" } },
  { env: { APPDATA: "/roaming/" } },
  { env: { HOME: "/home/synthetic" }, platform: "linux" },
  { env: { HOME: "/home/synthetic" }, platform: "darwin" },
  { env: { HOME: "rel", USERPROFILE: "/users/synthetic" }, platform: "linux" },
  { env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/" } },
].map((entry) => ({
  ...entry,
  path: resolveCodevalancheDesktopCodexThreadStorePath(entry.env as any, { platform: (entry.platform ?? "linux") as any, homedir: () => "/fallback-home" }),
}))

// ---------------------------------------------------------------- scenarios
const NOW = (n: number) => `2026-10-29T12:${String(n).padStart(2, "0")}:00.000Z`
const appCtx = { valueSha256: "a".repeat(64), bindingSha256: "b".repeat(64), source: "additional_context" }
const usage = { format: "creator.codex_cli.usage_checkpoint.v1", input_tokens: 10, cached_input_tokens: 4.0, output_tokens: 7, reasoning_output_tokens: 2, cache_write_input_tokens: 0 }
const boundA = deriveCodevalancheDesktopCodexThreadBinding(identities.codexA)!
const boundB = deriveCodevalancheDesktopCodexThreadBinding(identities.codexB)!
const doc = (format: string, records: unknown[]) => JSON.stringify({ format, records })

type Op =
  | { op: "upsert"; workspaceId: string; conversationId: string; threadId: string; identity: string | null; now: string }
  | { op: "read"; workspaceId: string; conversationId: string; identity: string | null; requireBoundIdentity?: boolean; allowVerifiedAccountRefresh?: boolean; allowVerifiedModelSwitch?: boolean }
  | { op: "lookup"; workspaceId: string; conversationId: string; identity: string | null; requireBoundIdentity?: boolean }
  | { op: "appctx"; workspaceId: string; conversationId: string; threadId: string; identity: string; applicationContext: unknown; allowVerifiedAccountRefresh: boolean }
  | { op: "delete"; workspaceId: string; conversationId: string; identity: string | null }
  | { op: "checkout"; workspaceId: string; conversationId: string; threadId: string; identity: string | null; requireBoundIdentity: boolean }
  | { op: "restore"; record: unknown; identity: null; workspaceId?: undefined; conversationId?: undefined }

// The production caller (`_externalHarnessRuntime.ts:609`) always reads with
// these flags; `native` marks such a read.
const nativeRead = (identity: string, conversationId = "c1", workspaceId = "w1"): Op => ({
  op: "read", workspaceId, conversationId, identity, requireBoundIdentity: true,
  allowVerifiedAccountRefresh: identities[identity].account.driverId === "codex" && Boolean(identities[identity].account.accountRef),
  allowVerifiedModelSwitch: true,
})
const up = (identity: string | null, threadId: string, n: number, conversationId = "c1", workspaceId = "w1"): Op =>
  ({ op: "upsert", workspaceId, conversationId, threadId, identity, now: NOW(n) })

const scenarios: { name: string; initial: string | null; stagingDir?: boolean; ops: Op[] }[] = [
  { name: "fresh-two-accounts", initial: null, ops: [
    nativeRead("codexA"), up("codexA", "thread-a1", 1), nativeRead("codexA"), nativeRead("codexAmodel2"), nativeRead("codexArotated"),
    nativeRead("codexAotherHome"), nativeRead("codexB"), up("codexB", "thread-b1", 2), nativeRead("codexB"),
    up("codexAmodel2", "thread-a2", 3), nativeRead("codexA"), nativeRead("codexAmodel2"),
    { op: "read", workspaceId: "w1", conversationId: "c1", identity: "codexA", requireBoundIdentity: true },
    { op: "lookup", workspaceId: "w1", conversationId: "c1", identity: "codexArotated", requireBoundIdentity: true },
    up("codexA", "thread-a3", 4), nativeRead("codexA"), nativeRead("codexA", "c2"), nativeRead("codexA", "c1", "w2"),
  ] },
  { name: "api-key-and-local", initial: null, stagingDir: true, ops: [
    up("apiKey", "  thread-k1  ", 5), nativeRead("apiKey"), nativeRead("apiKeyRotated"), up("local", "thread-l1", 6, " c1 ", " w1 "),
    nativeRead("local"), up("aliasDriver", "thread-x", 7), nativeRead("aliasDriver"), up("unicode", "thread- \"\\\u0001ș", 8, "c-ü\u{1F600}"),
    nativeRead("unicode", "c-ü\u{1F600}"), up("apiKey", "", 9), up("apiKey", "t", 10, "  "),
  ] },
  { name: "preserve-checkpoints", initial: JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: [
    { workspaceId: "w1", conversationId: "c1", binding: boundA, threadId: "thread-a1", usageCheckpoint: usage, applicationContext: appCtx, updatedAt: " 2026-01-01T00:00:00.000Z " },
    { workspaceId: "w1", conversationId: "c9", binding: null, threadId: "unbound-other", updatedAt: "2025-06-01T00:00:00.000Z" },
    { workspaceId: "w1", conversationId: "c1", binding: boundB, threadId: "thread-b1", usageCheckpoint: { ...usage, format: "codevalanche.codex_sdk.usage_checkpoint.v1", cache_write_input_tokens: undefined } },
  ] }, null, 4), ops: [
    nativeRead("codexA"), nativeRead("codexB"), up("codexA", "thread-a1", 11), up("codexB", "thread-b2", 12), nativeRead("codexB"),
    { op: "lookup", workspaceId: "w1", conversationId: "c9", identity: "codexA", requireBoundIdentity: false },
    { op: "lookup", workspaceId: "w1", conversationId: "c9", identity: null, requireBoundIdentity: false },
    { op: "lookup", workspaceId: "w1", conversationId: "c9", identity: null, requireBoundIdentity: true },
    { op: "lookup", workspaceId: "w1", conversationId: "c1", identity: null },
  ] },
  { name: "legacy-v1-unbound", initial: doc("codevalanche.desktop.codex_threads.v1", [
    { workspaceId: "w1", conversationId: "c1", threadId: "legacy-thread" },
    { workspaceId: "w1", conversationId: "c2", threadId: "legacy-2", binding: null, updatedAt: "2026-02-03T04:05:06.789Z" },
  ]), ops: [
    nativeRead("codexA"), { op: "lookup", workspaceId: "w1", conversationId: "c1", identity: "codexA" },
    up(null, "legacy-2", 13, "c2"), up("codexA", "thread-a1", 14), nativeRead("codexA"),
  ] },
  { name: "creator-prefixed-formats", initial: doc("creator.desktop.codex_threads.v1", [{ workspaceId: "w", conversationId: "c", threadId: "t", usageCheckpoint: usage }]), ops: [
    up("codexA", "t", 15, "c", "w"), nativeRead("codexA", "c", "w"),
  ] },
  { name: "creator-v2", initial: doc("creator.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", binding: boundA, threadId: "t", updatedAt: "+010000-01-01T00:00:00.000Z" }, { workspaceId: "w", conversationId: "c", binding: { ...boundA, modelId: "older" }, threadId: "t0", updatedAt: "-000001-12-31T23:59:59.999Z" }]), ops: [
    nativeRead("codexA", "c", "w"), nativeRead("codexAmodel2", "c", "w"), up("codexAmodel2", "t2", 16, "c", "w"),
  ] },
  { name: "malformed-json", initial: "{\"format\": ", ops: [nativeRead("codexA"), up("codexA", "t", 17), nativeRead("codexA")] },
  { name: "bom", initial: "﻿" + doc("codevalanche.desktop.codex_threads.v2", []), ops: [nativeRead("codexA"), up("codexA", "t", 18)] },
  ...[
    ["wrong-format", doc("codevalanche.desktop.codex_threads.v3", [])],
    ["records-not-array", JSON.stringify({ format: "codevalanche.desktop.codex_threads.v2", records: {} })],
    ["null-doc", "null"],
    ["array-doc", "[]"],
    ["v1-with-binding", doc("codevalanche.desktop.codex_threads.v1", [{ workspaceId: "w", conversationId: "c", threadId: "t", binding: boundA }])],
    ["bad-digest", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", binding: { ...boundA, codexHomeId: boundA.codexHomeId.toUpperCase() } }])],
    ["bad-driver", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", binding: { ...boundA, driverId: "nope" } }])],
    ["bad-updated-at", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: "2026-02-30T00:00:00.000Z" }])],
    ["short-updated-at", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: "2026-02-03T00:00:00Z" }])],
    ["null-updated-at", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", updatedAt: null }])],
    ["empty-thread", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: " " }])],
    ["bad-usage", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", usageCheckpoint: { ...usage, cached_input_tokens: 11 } }])],
    ["fractional-usage", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", usageCheckpoint: { ...usage, output_tokens: 7.5 } }])],
    ["null-app-context", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", applicationContext: null }])],
    ["bad-app-context", doc("codevalanche.desktop.codex_threads.v2", [{ workspaceId: "w", conversationId: "c", threadId: "t", applicationContext: { ...appCtx, source: "other" } }])],
  ].map(([name, initial]) => ({ name, initial, ops: [nativeRead("codexA"), up("codexA", "t", 19)] as Op[] })),
  { name: "mutations", initial: null, ops: [
    up("codexA", "ta", 30), up("codexB", "tb", 31), up("codexA", "ta-other", 32, "c2"), up("apiKey", "tk", 33),
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "ta", identity: "codexA", applicationContext: appCtx, allowVerifiedAccountRefresh: true },
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "ta", identity: "codexA", applicationContext: { ...appCtx, source: "x" }, allowVerifiedAccountRefresh: true },
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "tb", identity: "codexA", applicationContext: appCtx, allowVerifiedAccountRefresh: true },
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "tk", identity: "apiKey", applicationContext: { ...appCtx, source: "legacy_composed" }, allowVerifiedAccountRefresh: false },
    up("codexA", "ta", 34), nativeRead("codexA"),
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "ta", identity: "codexArotated", applicationContext: null, allowVerifiedAccountRefresh: true },
    { op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "ta", identity: "codexA", applicationContext: null, allowVerifiedAccountRefresh: true },
    { op: "checkout", workspaceId: "w1", conversationId: "c1", threadId: "wrong", identity: "codexB", requireBoundIdentity: true },
    { op: "checkout", workspaceId: " w1 ", conversationId: "c1", threadId: " tb ", identity: "codexB", requireBoundIdentity: true },
    { op: "restore", identity: null, record: { workspaceId: "w1", conversationId: "c1", binding: boundB, threadId: "tb", updatedAt: NOW(31) } },
    { op: "restore", identity: null, record: { workspaceId: "w1", conversationId: "c1", binding: { ...boundB, connectionId: "x" }, threadId: "tb" } },
    { op: "delete", workspaceId: "w1", conversationId: "c1", identity: "codexAotherHome" },
    { op: "delete", workspaceId: "w1", conversationId: "c1", identity: "codexA" },
    { op: "delete", workspaceId: "w1", conversationId: "c1", identity: null },
    { op: "delete", workspaceId: "w1", conversationId: "c1", identity: null },
  ] },
  { name: "mutations-on-malformed", initial: "not json", ops: [
    { op: "checkout", workspaceId: "w1", conversationId: "c1", threadId: "t", identity: "codexA", requireBoundIdentity: true },
  ] },
  { name: "delete-on-malformed", initial: "not json", ops: [{ op: "delete", workspaceId: "w1", conversationId: "c1", identity: null }] },
  { name: "restore-on-malformed", initial: "not json", ops: [{ op: "restore", identity: null, record: { workspaceId: "w", conversationId: "c", binding: null, threadId: "t" } }] },
  { name: "appctx-on-malformed", initial: "not json", ops: [{ op: "appctx", workspaceId: "w1", conversationId: "c1", threadId: "t", identity: "codexA", applicationContext: null, allowVerifiedAccountRefresh: true }] },
  { name: "invalid-identity", initial: null, ops: [nativeRead("relativeHome"), up("relativeHome", "t", 20), up("unknownDriver", "t", 21), up("emptyScope", "t", 22), up("emptyModel", "t", 23)] },
]

const scenarioResults = []
for (const scenario of scenarios) {
  const root = path.join(owned, scenario.name)
  const profile = path.join(root, "profile")
  fs.mkdirSync(root, { recursive: true })
  if (scenario.initial !== null || scenario.stagingDir) fs.mkdirSync(profile, { recursive: true })
  if (scenario.stagingDir) fs.mkdirSync(path.join(profile, ".tmp-private"))
  if (scenario.initial !== null) fs.writeFileSync(path.join(profile, "codex-threads.json"), scenario.initial)
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile }
  const storeIo = {
    readText: (file: string) => fs.promises.readFile(file, "utf8"),
    writeText: async (file: string, text: string) => {
      const handle = await fs.promises.open(file, "wx")
      try { await handle.writeFile(text, "utf8"); await handle.sync() } finally { await handle.close() }
    },
    ensureDir: (dir: string) => fs.promises.mkdir(dir, { recursive: true }).then(() => undefined),
  }
  const steps = []
  for (const op of scenario.ops) {
    const identity = op.identity === null ? undefined : identities[op.identity]
    let result
    if (op.op === "upsert") {
      result = await attemptAsync(() => upsertCodevalancheDesktopCodexThreadRecord({
        env, ...storeIo, workspaceId: op.workspaceId, conversationId: op.conversationId, threadId: op.threadId,
        identity, requireBoundIdentity: true, now: () => op.now,
      }))
    } else if (op.op === "read") {
      result = await attemptAsync(() => readCodevalancheDesktopCodexThreadRecord({
        env, readText: storeIo.readText, workspaceId: op.workspaceId, conversationId: op.conversationId, identity,
        requireBoundIdentity: op.requireBoundIdentity, allowVerifiedAccountRefresh: op.allowVerifiedAccountRefresh,
        allowVerifiedModelSwitch: op.allowVerifiedModelSwitch,
      }))
    } else if (op.op === "appctx") {
      result = await attemptAsync(() => updateCodevalancheDesktopCodexThreadApplicationContext({
        env, ...storeIo, workspaceId: op.workspaceId, conversationId: op.conversationId, threadId: op.threadId, identity,
        applicationContext: op.applicationContext as any, allowVerifiedAccountRefresh: op.allowVerifiedAccountRefresh,
      }))
    } else if (op.op === "delete") {
      result = await attemptAsync(() => deleteCodevalancheDesktopCodexThreadRecord({ env, ...storeIo, workspaceId: op.workspaceId, conversationId: op.conversationId, identity }))
    } else if (op.op === "checkout") {
      result = await attemptAsync(() => checkoutCodevalancheDesktopCodexThreadRecord({
        env, ...storeIo, workspaceId: op.workspaceId, conversationId: op.conversationId, threadId: op.threadId, identity, requireBoundIdentity: op.requireBoundIdentity,
      }))
    } else if (op.op === "restore") {
      result = await attemptAsync(() => restoreCodevalancheDesktopCodexThreadRecord({ env, ...storeIo, record: op.record as any }))
    } else {
      result = await attemptAsync(() => lookupCodevalancheDesktopCodexThreadRecords({
        env, readText: storeIo.readText, workspaceId: op.workspaceId, conversationId: op.conversationId, identity,
        requireBoundIdentity: op.requireBoundIdentity,
      }).then((lookup) => ({ stored: lookup.stored.map((record) => record.threadId), resumable: lookup.resumable?.threadId ?? null, refusal: lookup.refusal })))
    }
    const file = path.join(profile, "codex-threads.json")
    const entries = fs.existsSync(profile)
      ? fs.readdirSync(profile).map((name) => name.replace(/^codex-threads\.json\.corrupt-\d+-[0-9a-f-]{36}$/, "codex-threads.json.corrupt-*")).sort()
      : null
    const staging = scenario.stagingDir ? fs.readdirSync(path.join(profile, ".tmp-private")) : null
    steps.push({ op, result, file: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, entries, staging })
  }
  scenarioResults.push({ name: scenario.name, initial: scenario.initial, stagingDir: Boolean(scenario.stagingDir), steps })
}

fs.mkdirSync(new URL(".", out), { recursive: true })
fs.writeFileSync(out, JSON.stringify({
  source: "actual Node lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts + connection/credential-scope derivations (node --experimental-strip-types, posix)",
  identities, bindings, connections, credentialScopes, pathCases, scenarios: scenarioResults,
}, null, 2) + "\n")
fs.rmSync(owned, { recursive: true, force: true })
console.log(JSON.stringify({ scenarios: scenarioResults.length, steps: scenarioResults.reduce((n, s) => n + s.steps.length, 0) }))
