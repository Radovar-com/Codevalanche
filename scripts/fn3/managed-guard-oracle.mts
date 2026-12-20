// L5e leftover 2: the managed-connection run guard
// (`captureCodevalancheDesktopManagedConnectionRunGuard`) a run of a native slot
// or an account captures before it starts and before every prompt it sends, for
// desktop/native/rust/codevalanche-ai-connections/src/configured/guard.rs.
//
// Runs Node's real guard over real profile folders in temporary directories. A
// case is a list of steps: folder changes, then a capture and the checks a run
// makes (the configured identity, whether a new prompt may be dispatched, and
// the source fence `send` holds). The answers carry no paths and no hashes, so
// the folders are free. Everything is synthetic.
//
//   node --experimental-strip-types scripts/fn3/managed-guard-oracle.mts
// Writes tests/fixtures/fn3-agent-runtime/managed-guard-node.json.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import module from "node:module"
import { createHash } from "node:crypto"

module.registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context) } })
assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const OUT = path.join(root, "tests/fixtures/fn3-agent-runtime/managed-guard-node.json")
for (const key of Object.keys(process.env)) if (/^(CODEVALANCHE_|CREATOR_)/u.test(key)) delete process.env[key]

const { captureCodevalancheDesktopManagedConnectionRunGuard } = await import(path.join(root, "lib/desktop/codevalancheDesktopManagedConnectionConfigurationRunGuard.ts"))
const { listCodevalancheDesktopCodexAccountProfiles } = await import(path.join(root, "lib/desktop/codevalancheDesktopCodexAccountProfiles.ts"))
const { deriveCodevalancheProviderInstance } = await import(path.join(root, "lib/ai/codevalancheProviderConnectionDerivation.ts"))
const { listCodevalancheDesktopClaudeAccountProfiles } = await import(path.join(root, "lib/desktop/codevalancheDesktopClaudeAccountProfiles.ts"))

type Json = any
type Op = Json[]
const id = (n: number) => `cvconn_${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`
const fixed = (n: number) => id(100 + n)
const CODEX = fixed(1), CLAUDE = fixed(2), GEMINI = fixed(3), ZCODE = fixed(4), CODEX_ACCT = fixed(5), CLAUDE_ACCT = fixed(6), LOCAL = fixed(7), LMS = fixed(8), COMPAT = fixed(9), CODEX_ACCT2 = fixed(10)
const A_CODEX = "acct_0000000a", A_CLAUDE = "acct_0000000b", A_CODEX2 = "acct_0000000c"
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwt = (claims: unknown) => `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.c2lnbmF0dXJl`
const codexAuth = (account: string) => {
  const claims = (exp?: number) => ({ sub: "synthetic-subject", email: "Synthetic@Example.COM", exp,
    "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: "synthetic-user", chatgpt_plan_type: "plus" } })
  return JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: "2026-01-02T03:04:05.000Z",
    tokens: { id_token: jwt(claims()), access_token: jwt(claims(4_102_444_800)), refresh_token: "synthetic-refresh", account_id: account } }) + "\n"
}
const claudeLogin = (home: string, email = "Synthetic@Example.com"): Op[] => [
  ["write", `${home}/.credentials.json`, "synthetic opaque credential file", 0o600],
  ["write", `${home}/.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: email } }), 0o600]]
const managedStore = (entries: Json[]): Op[] => [
  ["mkdir", "managed-connection-configuration", 0o700],
  ["write", "managed-connection-configuration.anchor.json", JSON.stringify({ schemaVersion: 1, storeId: "11111111-1111-4111-8111-111111111111" }) + "\n", 0o600],
  ["write", "managed-connection-configuration/state.json", JSON.stringify({ schemaVersion: 1, storeId: "11111111-1111-4111-8111-111111111111", entries, requests: [] }) + "\n", 0o600]]
const record = (cid: string, source: string, o: Json = {}) => ({ connectionId: cid, sourceKey: source, revision: 1, label: null, enabledForNewRuns: true, detached: false, ...o })
const slot = (name: string, cid: string): Op => ["identity", name, cid]
const ALL_SLOTS: Op[] = [slot("codex-primary", CODEX), slot("claude-primary", CLAUDE), slot("gemini-primary", GEMINI), slot("zcode-primary", ZCODE),
  slot("creator-local", LOCAL), slot("lmstudio", LMS), slot("openai-compatible-local", COMPAT)]
const accountOps = (harness: string, profile: string, cid: string): Op => ["account", harness, profile, cid]

function applyFs(rootDir: string, env: Record<string, string | undefined>, op: Op) {
  const dir = path.join(rootDir, "user"), home = path.join(rootDir, "home")
  const sub = (p: string) => String(p).replace("$U", dir).replace("$HOME", home)
  const abs = (p: string) => { const s = sub(p); return s.startsWith("/") ? s : path.join(dir, s) }
  const [kind, a, b, c, d] = op as [string, any, any, any, any]
  switch (kind) {
    case "mkdir": fs.mkdirSync(abs(a), { recursive: true }); fs.chmodSync(abs(a), b ?? 0o700); break
    case "write": fs.mkdirSync(path.dirname(abs(a)), { recursive: true }); fs.writeFileSync(abs(a), b); fs.chmodSync(abs(a), c ?? 0o600); break
    case "symlink": fs.symlinkSync(sub(a), abs(b)); break
    case "rm": fs.rmSync(abs(a), { recursive: true, force: true }); break
    case "env": if (b === null) delete env[a]; else env[a] = sub(b); break
    case "lock": fs.writeFileSync(path.join(dir, `managed-connection-source-${createHash("sha256").update(a).digest("hex")}.lock`), b, { mode: 0o600 }); break
    case "identity": {
      const folder = path.join(dir, "configured-connection-identities")
      fs.mkdirSync(folder, { recursive: true }); fs.chmodSync(folder, 0o700)
      fs.writeFileSync(path.join(folder, `${a}.json`), JSON.stringify({ schemaVersion: 1, slot: a, configuredConnectionId: b }) + "\n"); fs.chmodSync(path.join(folder, `${a}.json`), 0o600); break
    }
    case "account": {
      const folder = path.join(dir, a === "codex" ? "codex-account-profiles" : "claude-account-profiles"), homeDir = path.join(folder, b)
      fs.mkdirSync(homeDir, { recursive: true }); fs.chmodSync(folder, 0o700); fs.chmodSync(homeDir, 0o700)
      fs.writeFileSync(path.join(homeDir, "codevalanche-connection.json"), JSON.stringify({ schemaVersion: 1, harnessId: a, profileId: b, configuredConnectionId: c }) + "\n")
      fs.chmodSync(path.join(homeDir, "codevalanche-connection.json"), 0o600); break
    }
    default: throw new Error(`unknown op ${kind}`)
  }
}

/** A capture: which driver, and which legacy connection id the choice named (a literal or a profile's). */
type Capture = { driver: string; legacy?: string | { codex?: number; claude?: number } | null }
type Step = { label: string; fs?: Op[]; env?: Record<string, string | null>; capture?: Capture; check?: boolean }
type Case = { id: string; setup: Op[]; steps: Step[]; results: Json[] }
const cases: Case[] = []
const add = (caseId: string, setup: Op[], steps: Step[]) => cases.push({ id: caseId, setup, steps, results: [] })
const ALL_DRIVERS = ["codex", "anthropic-cli", "gemini", "zai-plan", "creator-local", "lmstudio", "openai-compatible-local", "openai", "anthropic", "acp", "deepseek"]

add("no-root", [], [{ label: "every driver is neutral without a profile folder", env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: null }, capture: { driver: "codex" }, check: true },
  { label: "", capture: { driver: "creator-local" }, check: true }])
add("api-key-drivers", [...ALL_SLOTS], ALL_DRIVERS.filter(d => !["codex", "anthropic-cli", "gemini", "zai-plan", "creator-local", "lmstudio", "openai-compatible-local"].includes(d))
  .map(driver => ({ label: `${driver} keeps its own custody`, capture: { driver }, check: true })))
add("slots", [...ALL_SLOTS, ["env", "CODEX_HOME", "$HOME/codex"], ["mkdir", "$HOME/codex", 0o700], ["write", "$HOME/codex/auth.json", codexAuth("synthetic-account-1"), 0o600],
  ["env", "CLAUDE_CONFIG_DIR", "$HOME/claude"], ["mkdir", "$HOME/claude", 0o700], ...claudeLogin("$HOME/claude")],
  ["codex", "anthropic-cli", "gemini", "zai-plan", "creator-local", "lmstudio", "openai-compatible-local"].map(driver => ({ label: `${driver} slot`, capture: { driver }, check: true })))
add("no-identity", [], [{ label: "a slot without an identity file", capture: { driver: "lmstudio" }, check: true },
  { label: "an identity appears after the capture", fs: [slot("lmstudio", LMS)], check: true },
  { label: "captured again", capture: { driver: "lmstudio" }, check: true }])
add("bad-identity", [slot("lmstudio", LMS), slot("creator-local", LOCAL)], [
  { label: "an identity file that does not parse", fs: [["write", "configured-connection-identities/lmstudio.json", "{", 0o600]], capture: { driver: "lmstudio" }, check: true },
  { label: "a foreign slot name inside", fs: [["write", "configured-connection-identities/creator-local.json", JSON.stringify({ schemaVersion: 1, slot: "lmstudio", configuredConnectionId: LOCAL }), 0o600]], capture: { driver: "creator-local" }, check: true },
  { label: "a linked identity folder", fs: [["rm", "configured-connection-identities"], ["mkdir", "elsewhere", 0o700], ["symlink", "$U/elsewhere", "configured-connection-identities"]], capture: { driver: "lmstudio" }, check: true },
  { label: "no identity folder at all", fs: [["rm", "configured-connection-identities"], ["rm", "elsewhere"]], capture: { driver: "lmstudio" }, check: true }])
add("policy", [...ALL_SLOTS], [
  { label: "no store", capture: { driver: "lmstudio" }, check: true },
  { label: "a record that allows", fs: managedStore([record(LMS, "slot:lmstudio")]), capture: { driver: "lmstudio" }, check: true },
  { label: "disabled for new runs", fs: managedStore([record(LMS, "slot:lmstudio", { enabledForNewRuns: false })]), capture: { driver: "lmstudio" }, check: true },
  { label: "detached", fs: managedStore([record(LMS, "slot:lmstudio", { detached: true })]), capture: { driver: "lmstudio" }, check: true },
  { label: "the record names another source", fs: managedStore([record(LMS, "slot:creator-local")]), capture: { driver: "lmstudio" }, check: true },
  { label: "the record names another connection", fs: managedStore([record(COMPAT, "slot:lmstudio")]), capture: { driver: "lmstudio" }, check: true },
  { label: "a record for a sibling only", fs: managedStore([record(LOCAL, "slot:creator-local", { enabledForNewRuns: false })]), capture: { driver: "lmstudio" }, check: true },
  { label: "an invalid store", fs: [["write", "managed-connection-configuration/state.json", "{", 0o600]], capture: { driver: "lmstudio" }, check: true },
  { label: "the store goes away", fs: [["rm", "managed-connection-configuration"], ["rm", "managed-connection-configuration.anchor.json"]], capture: { driver: "lmstudio" }, check: true },
])
add("policy-changes-after-capture", [...ALL_SLOTS, ...managedStore([record(LMS, "slot:lmstudio")])], [
  { label: "captured while allowed", capture: { driver: "lmstudio" }, check: true },
  { label: "disabled afterwards", fs: managedStore([record(LMS, "slot:lmstudio", { enabledForNewRuns: false })]), check: true },
  { label: "enabled again", fs: managedStore([record(LMS, "slot:lmstudio")]), check: true },
  { label: "the identity changes", fs: [slot("lmstudio", COMPAT)], check: true },
  { label: "the identity file goes away", fs: [["rm", "configured-connection-identities/lmstudio.json"]], check: true },
])
add("source-fence", [...ALL_SLOTS], [
  { label: "a free source", capture: { driver: "creator-local" }, check: true },
  { label: "a lock left by something else", fs: [["write", `managed-connection-source-${"0".repeat(64)}.lock`, "x", 0o600]], check: true },
  { label: "a fresh ownerless lock on the source", fs: [["lock", "slot:creator-local", "x"]], check: true },
  { label: "a lock of a process that is gone", fs: [["rm", `managed-connection-source-${createHash("sha256").update("slot:creator-local").digest("hex")}.lock`], ["lock", "slot:creator-local", "2147483646:1:x\n"]], check: true },
])
add("codex-accounts", [accountOps("codex", A_CODEX, CODEX_ACCT), accountOps("codex", A_CODEX2, CODEX_ACCT2), slot("codex-primary", CODEX),
  ["write", `codex-account-profiles/${A_CODEX}/auth.json`, codexAuth("synthetic-account-2"), 0o600], ["write", `codex-account-profiles/${A_CODEX2}/auth.json`, codexAuth("synthetic-account-1"), 0o600],
  ["env", "CODEX_HOME", "$HOME/codex"], ["mkdir", "$HOME/codex", 0o700], ["write", "$HOME/codex/auth.json", codexAuth("synthetic-account-1"), 0o600]], [
  { label: "no connection named: the default home", capture: { driver: "codex" }, check: true },
  { label: "the configured identity of a profile", capture: { driver: "codex", legacy: CODEX_ACCT }, check: true },
  { label: "the other profile's identity", capture: { driver: "codex", legacy: CODEX_ACCT2 }, check: true },
  { label: "a legacy connection id of a profile", capture: { driver: "codex", legacy: { codex: 0 } }, check: true },
  { label: "the legacy id of the default sign-in", capture: { driver: "codex", legacy: { codex: -1 } }, check: true },
  { label: "an unknown configured id", capture: { driver: "codex", legacy: id(999) }, check: true },
  { label: "an id with blanks around it", capture: { driver: "codex", legacy: ` ${CODEX_ACCT} ` }, check: true },
  { label: "the profile is disabled", fs: managedStore([record(CODEX_ACCT, `profile:codex:${A_CODEX}`, { enabledForNewRuns: false })]), capture: { driver: "codex", legacy: CODEX_ACCT }, check: true },
  { label: "its sibling stays allowed", capture: { driver: "codex", legacy: CODEX_ACCT2 }, check: true },
  { label: "the record is for the slot", fs: managedStore([record(CODEX_ACCT, "slot:codex-primary")]), capture: { driver: "codex", legacy: CODEX_ACCT }, check: true },
  { label: "the profile's identity file is invalid", fs: [["write", `codex-account-profiles/${A_CODEX}/codevalanche-connection.json`, "{", 0o600]], capture: { driver: "codex", legacy: CODEX_ACCT }, check: true },
  { label: "CODEX_HOME names the profile home", fs: [["env", "CODEX_HOME", `$U/codex-account-profiles/${A_CODEX2}`]], capture: { driver: "codex" }, check: true },
  { label: "CODEX_HOME names a folder inside it", fs: [["env", "CODEX_HOME", `$U/codex-account-profiles/${A_CODEX2}/nested`]], capture: { driver: "codex" }, check: true },
  { label: "CODEX_HOME is not set", fs: [["env", "CODEX_HOME", null]], capture: { driver: "codex" }, check: true },
])
add("claude-accounts", [accountOps("claude-code", A_CLAUDE, CLAUDE_ACCT), slot("claude-primary", CLAUDE), ...claudeLogin(`$U/claude-account-profiles/${A_CLAUDE}`, "Other@Example.com"),
  ["env", "CLAUDE_CONFIG_DIR", "$HOME/claude"], ["mkdir", "$HOME/claude", 0o700], ...claudeLogin("$HOME/claude")], [
  { label: "no connection named", capture: { driver: "anthropic-cli" }, check: true },
  { label: "the configured identity of a profile", capture: { driver: "anthropic-cli", legacy: CLAUDE_ACCT }, check: true },
  { label: "a legacy id of the profile", capture: { driver: "anthropic-cli", legacy: { claude: 0 } }, check: true },
  { label: "the legacy id of the default sign-in", capture: { driver: "anthropic-cli", legacy: { claude: -1 } }, check: true },
  { label: "disabled", fs: managedStore([record(CLAUDE_ACCT, `profile:claude-code:${A_CLAUDE}`, { enabledForNewRuns: false })]), capture: { driver: "anthropic-cli", legacy: CLAUDE_ACCT }, check: true },
  { label: "CLAUDE_CONFIG_DIR names the profile", fs: [["env", "CLAUDE_CONFIG_DIR", `$U/claude-account-profiles/${A_CLAUDE}`]], capture: { driver: "anthropic-cli" }, check: true },
  { label: "CLAUDE_CONFIG_DIR is not set", fs: [["env", "CLAUDE_CONFIG_DIR", null]], capture: { driver: "anthropic-cli" }, check: true },
])

// -- the player -----------------------------------------------------------------
const profileLegacy = (env: Record<string, string | undefined>, which: "codex" | "claude", index: number): string | null => {
  const profiles = which === "codex" ? listCodevalancheDesktopCodexAccountProfiles(env) : listCodevalancheDesktopClaudeAccountProfiles(env)
  return profiles[index]?.connectionId ?? null
}
for (const c of cases) {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "l5e-guard-")))
  for (const d of ["user", "home"]) fs.mkdirSync(path.join(rootDir, d), { recursive: true })
  fs.chmodSync(path.join(rootDir, "user"), 0o700)
  const env: Record<string, string | undefined> = { HOME: path.join(rootDir, "home"), PATH: "/usr/bin:/bin", CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(rootDir, "user") }
  for (const op of c.setup) applyFs(rootDir, env, op)
  let guard: Json = null
  let captured: Json = null
  for (const step of c.steps) {
    for (const [k, v] of Object.entries(step.env ?? {})) { if (v === null) delete env[k]; else env[k] = v }
    for (const op of step.fs ?? []) applyFs(rootDir, env, op)
    if (step.capture) {
      let legacy: string | undefined
      const named = step.capture.legacy
      if (named && typeof named === "object") {
        const which = named.codex !== undefined ? "codex" : "claude"
        const index = (named.codex ?? named.claude)!
        // A profile's legacy id; -1 is the id the default sign-in derives (the default home's own profile).
        legacy = (index >= 0 ? profileLegacy(env, which, index) : defaultLegacy(env, which)) ?? undefined
      } else legacy = named ?? undefined
      guard = captureCodevalancheDesktopManagedConnectionRunGuard({ ...env }, step.capture.driver, legacy)
      captured = { driver: step.capture.driver, legacy: legacy ?? null }
    }
    const result: Json = { captured }
    if (step.check && guard) {
      result.configuredConnectionId = guard.configuredConnectionId
      result.canDispatch = guard.canDispatchNewPrompt()
      const locks = () => fs.readdirSync(path.join(rootDir, "user")).filter(name => name.startsWith("managed-connection-source-")).length
      const before = locks()
      let sent: string
      let nested: string | null = null
      try {
        guard.send(() => { sent = "ran"; try { guard.send(() => "nested") ; nested = "ran" } catch (error) { nested = (error as Error).message } })
        sent = sent!
      } catch (error) { sent = (error as Error).message }
      result.send = sent
      result.nested = nested
      result.locksBefore = before
      result.locksAfter = locks()
      let adopted: string
      try { adopted = await guard.adopt(async () => "ran") } catch (error) { adopted = (error as Error).message }
      result.adopt = adopted
    }
    c.results.push(result)
  }
  fs.rmSync(rootDir, { recursive: true, force: true })
}

function defaultLegacy(_env: Record<string, string | undefined>, which: "codex" | "claude"): string | null {
  // The connection id the default sign-in derives from its account.
  return which === "codex"
    ? deriveCodevalancheProviderInstance({ driverId: "codex", binding: { kind: "account", accountRef: "synthetic-account-1" } }).providerInstanceId
    : deriveCodevalancheProviderInstance({ driverId: "anthropic-cli", binding: { kind: "account", accountRef: "synthetic@example.com" } }).providerInstanceId
}

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify({ node: process.version, cases }, null, 1) + "\n")
console.log(`wrote ${path.relative(root, OUT)}: ${cases.length} cases, ${cases.reduce((n, c) => n + c.steps.length, 0)} steps`)
