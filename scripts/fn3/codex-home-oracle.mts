// L1b: Codex separate history (Node commit 6d2a1f761), for
// codevalanche-ai-connections/src/accounts/codex_home.rs and the run side in
// codevalanche-agent-runtime (fn2_adapter + plan_stores::codex_threads).
//
// Runs Node's real `codevalancheDesktopCodexHome.ts` over synthetic homes
// (HOME points at a scratch folder; no real ~/.codex is read): the GET
// `codex/history-separation` body (`readCodevalancheDesktopCodexHistorySeparation`),
// the home a run uses (`resolveCodevalancheDesktopCodexHome`), the home one
// conversation continues in (`selectCodevalancheDesktopCodexContinuationHome`
// over the thread store's real home digests,
// `deriveCodevalancheDesktopCodexThreadHomeId`), and the run environment's
// CODEX_HOME from Node's real `prepareCodexCliSubscriptionRunIdentity` (the
// continuation home, retried without it on any prepare failure; own home when
// separated, or the inherited env). Its native renewal is stubbed to fail, as
// the Rust run never renews. Auth files are 0600 (umask 077).
// Paths are written relative to the case's scratch root.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  isCodevalancheDesktopCodexHistorySeparated,
  readCodevalancheDesktopCodexHistorySeparation,
  resolveCodevalancheDesktopCodexHome,
  resolveCodevalancheDesktopOwnCodexHome,
  resolveCodevalancheDesktopSharedCodexHome,
  selectCodevalancheDesktopCodexContinuationHome,
} from "../../lib/desktop/codevalancheDesktopCodexHome.ts"
import {
  deriveCodevalancheDesktopCodexThreadHomeId,
  readCodevalancheDesktopCodexThreadHomeIds,
} from "../../lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts"
import { resolveCodevalancheDesktopCodexCliSourceCodexHome } from "../../lib/desktop/codevalancheDesktopCodexCliSourceAuth.ts"
import { prepareCodexCliSubscriptionRunIdentity } from "../../lib/desktop/codexCliRunSessionIdentity.ts"
import { deriveCodevalancheProviderInstance } from "../../lib/ai/codevalancheProviderConnectionDerivation.ts"

assert.equal(process.version, "v24.24.0")
process.umask(0o077)
const connectionFor = (accountRef: string) => deriveCodevalancheProviderInstance({ driverId: "codex", binding: { kind: "account", accountRef } }).providerInstanceId
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const FUTURE_S = 4_102_444_800 // 2100-01-01
const PAST_S = 1_000_000_000 // 2001-09-09
type Auth = "none" | "ready-a" | "ready-b" | "expired-a" | "expired-disabled-a" | "api-key" | "corrupt" | "symlink" | "dir"
function authJson(account: string, exp: number, refresh = "refresh-fixture") {
  const claims = { sub: "user-sub", email: "fixture@example.invalid", exp,
    "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: "user-1", chatgpt_plan_type: "pro" } }
  const jwt = `${b64({ alg: "none" })}.${b64(claims)}.sig`
  return JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: refresh, account_id: account }, last_refresh: null })
}
// Fixed expiries: the Rust replay reads the same verdict whenever it runs.
const AUTH: Record<Exclude<Auth, "none" | "symlink" | "dir">, string> = {
  "ready-a": authJson("acct-a", FUTURE_S),
  "ready-b": authJson("acct-b", FUTURE_S),
  "expired-a": authJson("acct-a", PAST_S),
  "expired-disabled-a": authJson("acct-a", PAST_S, "codevalanche-disabled-refresh-x"),
  "api-key": JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-fixture-not-a-key" }),
  corrupt: "{not json",
}
type Separation = "none" | "shared" | "separated-true" | "wrong-format" | "corrupt" | "dir"
const SEPARATION: Record<Exclude<Separation, "none" | "dir">, string> = {
  shared: JSON.stringify({ format: "codevalanche.desktop.codex_history_separation.v1", separated: false, chosenAt: "2026-11-01T00:00:00.000Z" }) + "\n",
  "separated-true": JSON.stringify({ format: "codevalanche.desktop.codex_history_separation.v1", separated: true }),
  "wrong-format": JSON.stringify({ format: "other.v1", separated: false }),
  corrupt: "{not json",
}
type Stored = "none" | "own" | "shared" | "both" | "other"

const scratch = fs.mkdtempSync(path.join(process.env.FN3_TEST_ROOT || os.tmpdir(), "codex-home-oracle-"))
const savedHome = process.env.HOME, savedProfile = process.env.USERPROFILE
const writeAuth = (home: string, auth: Auth, root: string) => {
  if (auth === "none") return
  fs.mkdirSync(home, { recursive: true })
  const file = path.join(home, "auth.json")
  if (auth === "dir") { fs.mkdirSync(file); return }
  if (auth === "symlink") {
    const target = path.join(root, "elsewhere-auth.json")
    fs.writeFileSync(target, AUTH["ready-a"])
    fs.symlinkSync(target, file)
    return
  }
  fs.writeFileSync(file, AUTH[auth])
}
const rel = (root: string, value: string | null) => value === null ? null : path.relative(root, value) || "."

const cases: unknown[] = []
const authStates: Auth[] = ["none", "ready-a", "ready-b", "expired-a", "expired-disabled-a", "api-key", "corrupt", "symlink", "dir"]
const separations: Separation[] = ["none", "shared", "separated-true", "wrong-format", "corrupt", "dir"]
const combos: Array<{ own: Auth, shared: Auth, separation: Separation, codexHome: string | null, stored: Stored, userData: boolean, account?: string }> = []
for (const own of authStates) for (const shared of ["none", "ready-a", "ready-b", "expired-a", "expired-disabled-a", "corrupt"] as Auth[]) {
  combos.push({ own, shared, separation: "none", codexHome: null, stored: "shared", userData: true })
}
for (const separation of separations) for (const stored of ["none", "own", "shared", "both", "other"] as Stored[]) {
  combos.push({ own: "ready-a", shared: "ready-a", separation, codexHome: null, stored, userData: true })
}
for (const stored of ["none", "own", "shared", "both", "other"] as Stored[]) {
  combos.push({ own: "ready-a", shared: "expired-disabled-a", separation: "none", codexHome: null, stored, userData: true })
  combos.push({ own: "ready-a", shared: "none", separation: "none", codexHome: null, stored, userData: true })
  combos.push({ own: "ready-a", shared: "expired-a", separation: "none", codexHome: null, stored, userData: true })
}
combos.push({ own: "ready-a", shared: "ready-a", separation: "none", codexHome: "explicit-codex", stored: "shared", userData: true })
combos.push({ own: "ready-a", shared: "ready-a", separation: "none", codexHome: "   ", stored: "shared", userData: true })
combos.push({ own: "ready-a", shared: "ready-a", separation: "none", codexHome: null, stored: "shared", userData: false })
combos.push({ own: "ready-a", shared: "ready-a", separation: "shared", codexHome: null, stored: "none", userData: false })
// The selected connection is another account: no home prepares for it.
for (const stored of ["none", "shared"] as Stored[]) for (const separation of ["none", "shared"] as Separation[]) {
  combos.push({ own: "ready-a", shared: "ready-a", separation, codexHome: null, stored, userData: true, account: "acct-b" })
}
combos.push({ own: "ready-a", shared: "ready-a", separation: "none", codexHome: "explicit-codex", stored: "shared", userData: true, account: "acct-b" })

let index = 0
for (const combo of combos) {
  const root = path.join(scratch, `case-${index++}`)
  const home = path.join(root, "home")
  const userData = path.join(root, "user-data")
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(userData, { recursive: true })
  process.env.HOME = home; process.env.USERPROFILE = home
  const env: Record<string, string> = { HOME: home, USERPROFILE: home }
  if (combo.userData) env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = userData
  if (combo.codexHome !== null) env.CODEX_HOME = combo.codexHome.trim() ? path.join(root, combo.codexHome) : combo.codexHome
  const own = path.join(userData, "providers", "codex-subscription")
  const shared = resolveCodevalancheDesktopSharedCodexHome()
  writeAuth(own, combo.own, root)
  writeAuth(shared, combo.shared, root)
  const separationFile = path.join(userData, "codex-history-separation.json")
  if (combo.separation === "dir") fs.mkdirSync(separationFile)
  else if (combo.separation !== "none") fs.writeFileSync(separationFile, SEPARATION[combo.separation])
  // The thread store's real document, with the digests it records per home.
  const ownId = deriveCodevalancheDesktopCodexThreadHomeId(own)!
  const sharedId = deriveCodevalancheDesktopCodexThreadHomeId(shared)!
  const otherId = deriveCodevalancheDesktopCodexThreadHomeId(path.join(root, "other-home"))!
  const ids = { none: [], own: [ownId], shared: [sharedId], both: [ownId, sharedId], other: [otherId] }[combo.stored]
  const state = readCodevalancheDesktopCodexHistorySeparation(env)
  const separated = isCodevalancheDesktopCodexHistorySeparated(env)
  const resolved = resolveCodevalancheDesktopCodexHome(env)
  const storedIds = new Set<string>(ids)
  const continuation = selectCodevalancheDesktopCodexContinuationHome({ env, storedHomeIds: storedIds, homeId: deriveCodevalancheDesktopCodexThreadHomeId })
  // Node's real `prepareCodexCliSubscriptionRunIdentity` for the default
  // account of this conversation: its run CODEX_HOME, or its refusal.
  const connectionId = connectionFor(combo.account ?? "acct-a")
  const prepared = await prepareCodexCliSubscriptionRunIdentity({
    env, connectionId, expectedDriverId: "codex", model: "gpt-fixture", platform: process.platform,
    workspaceRoot: root, executablePath: path.join(root, "no-codex"),
    readContinuationHomeIds: async () => storedIds,
    refreshNativeSubscriptionAuth: async () => ({ authenticated: false, accountId: null, code: "codex_cli_native_signed_out" }),
  })
  const prepare = prepared.ok
    ? { ok: true, home: rel(root, resolveCodevalancheDesktopCodexHome(prepared.runEnv)), named: prepared.runEnv.CODEX_HOME === undefined ? null : rel(root, prepared.runEnv.CODEX_HOME) }
    : { ok: false, code: prepared.error.code }
  cases.push({
    ...combo,
    separationInput: combo.separation,
    separation: state,
    separated,
    resolved: rel(root, resolved),
    ownHome: rel(root, resolveCodevalancheDesktopOwnCodexHome(env)),
    continuation: rel(root, continuation),
    // The FN-2 surfaces' default Codex home (source auth, models, usage, limits).
    sourceHome: (() => { const home = resolveCodevalancheDesktopCodexCliSourceCodexHome(env, process.platform); return home === null ? null : rel(root, home) })(),
    connection: combo.account ?? "acct-a",
    prepare,
  })
}
// readCodevalancheDesktopCodexThreadHomeIds over the store document itself.
const storeRoot = path.join(scratch, "store")
fs.mkdirSync(storeRoot, { recursive: true })
const storePath = path.join(storeRoot, "codex-threads.json")
const bound = (fingerprint: string, codexHomeId: string) => ({ connectionId: "c".repeat(32), driverId: "codex", credentialFingerprint: fingerprint.repeat(32), codexHomeId, modelId: "m" })
const storeDoc = {
  format: "codevalanche.desktop.codex_threads.v2",
  records: [
    { workspaceId: "cws_a", conversationId: "cwc_a", threadId: "t1", updatedAt: "2026-10-01T00:00:00.000Z", binding: bound("a", "1".repeat(32)) },
    { workspaceId: "cws_a", conversationId: "cwc_a", threadId: "t2", updatedAt: "2026-10-02T00:00:00.000Z", binding: bound("b", "2".repeat(32)) },
    { workspaceId: "cws_a", conversationId: "cwc_b", threadId: "t3", updatedAt: "2026-10-03T00:00:00.000Z", binding: bound("d", "3".repeat(32)) },
    { workspaceId: "cws_a", conversationId: "cwc_a", threadId: "t4", updatedAt: "2026-10-04T00:00:00.000Z", binding: null },
  ],
}
fs.writeFileSync(storePath, JSON.stringify(storeDoc))
const storeEnv = { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: storePath }
const readText = (file: string) => fs.promises.readFile(file, "utf8")
const homeIds = {
  document: storeDoc,
  conversations: {
    a: [...await readCodevalancheDesktopCodexThreadHomeIds({ env: storeEnv, readText, workspaceId: "cws_a", conversationId: "cwc_a" })].sort(),
    b: [...await readCodevalancheDesktopCodexThreadHomeIds({ env: storeEnv, readText, workspaceId: "cws_a", conversationId: "cwc_b" })].sort(),
    none: [...await readCodevalancheDesktopCodexThreadHomeIds({ env: storeEnv, readText, workspaceId: "cws_a", conversationId: "cwc_none" })].sort(),
  },
}
// The digest the store records per home (`deriveCodevalancheDesktopCodexThreadHomeId`).
const homeIdVectors = ["/fixture/home/.codex", "/fixture/home/.codex/", "/fixture/x/../home/.codex", "  /fixture/padded  ", "relative/home", "", "/Fixture/Upper"]
  .map((home) => ({ home, id: deriveCodevalancheDesktopCodexThreadHomeId(home) }))
process.env.HOME = savedHome; process.env.USERPROFILE = savedProfile
fs.rmSync(scratch, { recursive: true, force: true })
fs.writeFileSync("tests/fixtures/fn3-agent-runtime/codex-home-node.json", JSON.stringify({ auth: AUTH, separationFiles: SEPARATION, cases, homeIds, homeIdVectors }, null, 1) + "\n")
console.log(JSON.stringify({ cases: cases.length, separated: (cases as Array<{ separated: boolean }>).filter((c) => c.separated).length, homeIds: homeIds.conversations }))
