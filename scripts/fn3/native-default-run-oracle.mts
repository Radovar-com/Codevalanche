// L5e leftover: `captureCodevalancheDesktopNativeDefaultRun` (a model-omitted run over a
// native sign-in), for desktop/native/rust/codevalanche-ai-connections/src/feed/default_run.rs.
//
// Runs Node's real authority over a real profile folder (a managed Claude account, the
// official runtime fixture, a workspace). A case is a list of steps: filesystem changes and
// calls (observe the choice, capture a run, check a held lease again). The Rust test builds the
// same folder at the same path and must answer each call the same way: the lease it hands
// back, or the code it refuses with. Nothing a lease holds is a digest of the machine: the
// native configuration fingerprint is compared against itself over time, so a case is what
// changes between two checks, never a hash value.
//
// Everything is synthetic. The folder is fixed (the source reference hashes the home).
//
//   node --experimental-strip-types scripts/fn3/native-default-run-oracle.mts
// Writes tests/fixtures/fn3-agent-runtime/native-default-run-node.json.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import module from "node:module"

module.registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context) } })
assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const OUT = path.join(root, "tests/fixtures/fn3-agent-runtime/native-default-run-node.json")
for (const key of Object.keys(process.env)) if (/^(CODEVALANCHE_|CREATOR_)/u.test(key)) delete process.env[key]
const api = await import(path.join(root, "lib/desktop/codevalancheDesktopNativeDefaultAuthority.ts"))

type Json = any
type Op = Json[]
const id = (n: number) => `cvconn_${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`
const A = { profile: "acct_0000000a", connection: id(105) }, B = { profile: "acct_0000000b", connection: id(106) }
const CODEX = { profile: "acct_0000000c", connection: id(104) }
const STORE = "11111111-1111-4111-8111-111111111111"
const managedStore = (entries: Json[]): Op[] => [
  ["mkdir", "managed-connection-configuration", 0o700],
  ["write", "managed-connection-configuration.anchor.json", JSON.stringify({ schemaVersion: 1, storeId: STORE }) + "\n", 0o600],
  ["write", "managed-connection-configuration/state.json", JSON.stringify({ schemaVersion: 1, storeId: STORE, entries, requests: [] }) + "\n", 0o600]]
const record = (cid: string, source: string, o: Json = {}) => ({ connectionId: cid, sourceKey: source, revision: 1, label: null, enabledForNewRuns: true, detached: false, ...o })
const claudeLogin = (profile: string, email = "same-subject@fixture.invalid"): Op[] => [
  ["write", `claude-account-profiles/${profile}/.credentials.json`, "opaque fixture credential; never forwarded", 0o600],
  ["write", `claude-account-profiles/${profile}/.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: email } }), 0o600]]
const home = (profile: string) => `$U/claude-account-profiles/${profile}`
const base: Op[] = [
  ["account", "claude-code", A.profile, A.connection], ["account", "claude-code", B.profile, B.connection], ...claudeLogin(A.profile), ...claudeLogin(B.profile),
  ["mkdir", "$ROOT/workspace", 0o755], ["write", "$ROOT/official-cli-fixture.exe", "fixture runtime, never executed", 0o755],
]
const choiceOf = (c: { connection: string }, extra: Json = {}) => ({ kind: "agent_default", connectionId: c.connection, driverId: "anthropic-cli", harnessId: "claude-code", ...extra })
const CMD = "$ROOT/official-cli-fixture.exe", WS = "$ROOT/workspace"
const input = (c: { connection: string }, extra: Json = {}) => ({ choice: choiceOf(c), connectionId: c.connection, driverId: "anthropic-cli", harnessId: "claude-code", command: CMD, ...extra })

type Call = { call: "observe" | "capture" | "assert"; name?: string; input?: Json; raw?: string }
type Step = { label: string; fs?: Op[]; calls?: Call[] }
const cases: { id: string; steps: Step[]; results: Json[] }[] = []
const add = (caseId: string, steps: Step[]) => cases.push({ id: caseId, steps, results: [] })

add("describe", [
  { label: "an exact configured source, no model invented", fs: base, calls: [
    { call: "observe", input: input(A) }, { call: "observe", input: input(B) },
    { call: "observe", input: { ...input(A), driverId: "anthropic" } }, { call: "observe", input: { ...input(A), harnessId: "codex" } },
    { call: "observe", input: { ...input(A), connectionId: id(901) } }, { call: "observe", input: { ...input(A), connectionId: "not-an-id" } }] },
  { label: "a native slot with no explicit home is not a default", fs: [["identity", "claude-primary", id(110)]], calls: [{ call: "observe", input: { ...input(A), connectionId: id(110) } }] },
])
add("lease", [
  { label: "capture for each account", fs: base, calls: [
    { call: "capture", name: "a", input: { ...input(A), choice: choiceOf(A), workspaceRoot: WS } },
    { call: "capture", name: "b", input: { ...input(B), choice: choiceOf(B), workspaceRoot: WS } },
    { call: "assert", name: "a" }, { call: "assert", name: "b" },
    { call: "capture", input: { ...input(B), choice: choiceOf(A, { connectionId: B.connection }) } },
    { call: "capture", input: { ...input(A), choice: choiceOf(B) } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A, { options: { nativeSourceRef: "ns1_x" } }) } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A, { harnessConnectionId: A.connection, nativeDefaultRef: "nd1_abc", configurationRevision: 3 }) } }] },
  { label: "a credential refresh keeps the lease usable", fs: [["write", `claude-account-profiles/${A.profile}/.credentials.json`, "refreshed opaque fixture credential", 0o600]],
    calls: [{ call: "observe", input: input(A) }, { call: "assert", name: "a" }, { call: "assert", name: "b" }] },
  { label: "a native configuration edit invalidates the admitted run", fs: [["write", `claude-account-profiles/${A.profile}/settings.json`, JSON.stringify({ model: "native-configured-model" }), 0o600]],
    calls: [{ call: "observe", input: input(A) }, { call: "assert", name: "a" }, { call: "assert", name: "b" },
      { call: "capture", name: "a2", input: { ...input(A), choice: choiceOf(A) } }, { call: "assert", name: "a2" }] },
  { label: "the local settings file too", fs: [["write", `claude-account-profiles/${A.profile}/settings.local.json`, "{\"model\":\"x\"}", 0o600]], calls: [{ call: "assert", name: "a2" }] },
  { label: "an environment name the configuration reads", calls: [{ call: "capture", name: "env", input: { ...input(B), choice: choiceOf(B), env: { ANTHROPIC_MODEL: "x" } } }] },
])
add("workspace", [
  { label: "capture with a workspace", fs: base, calls: [{ call: "capture", name: "w", input: { ...input(A), choice: choiceOf(A), workspaceRoot: WS } }, { call: "assert", name: "w" }] },
  { label: "a workspace setting appears", fs: [["mkdir", "$ROOT/workspace/.claude", 0o755], ["write", "$ROOT/workspace/.claude/settings.local.json", "{\"model\":\"workspace-native-model\"}", 0o644]],
    calls: [{ call: "assert", name: "w" }, { call: "observe", input: input(A) }, { call: "capture", name: "w2", input: { ...input(A), choice: choiceOf(A), workspaceRoot: WS } }, { call: "assert", name: "w2" }] },
  { label: "its content changes", fs: [["write", "$ROOT/workspace/.claude/settings.local.json", "{\"model\":\"other\"}", 0o644]], calls: [{ call: "assert", name: "w2" }] },
  { label: "a relative workspace is refused", calls: [{ call: "capture", input: { ...input(A), choice: choiceOf(A), workspaceRoot: "relative/workspace" } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A), workspaceRoot: "$ROOT/no-such-workspace" } }, { call: "capture", input: { ...input(A), choice: choiceOf(A), workspaceRoot: "" } }] },
  { label: "a workspace that goes away", fs: [["rm", "$ROOT/workspace"]], calls: [{ call: "assert", name: "w2" }] },
])
add("runtime", [
  { label: "capture, then the runtime changes", fs: base, calls: [{ call: "capture", name: "r", input: { ...input(A), choice: choiceOf(A) } }, { call: "assert", name: "r" }] },
  { label: "different official runtime bytes", fs: [["write", "$ROOT/official-cli-fixture.exe", "different official runtime fixture bytes", 0o755]], calls: [{ call: "assert", name: "r" }, { call: "capture", name: "r2", input: { ...input(A), choice: choiceOf(A) } }] },
  { label: "the runtime goes away", fs: [["rm", "$ROOT/official-cli-fixture.exe"]], calls: [{ call: "assert", name: "r2" }, { call: "capture", input: { ...input(A), choice: choiceOf(A) } }] },
  { label: "a relative command is refused", fs: [["write", "$ROOT/official-cli-fixture.exe", "x", 0o755]], calls: [{ call: "capture", input: { ...input(A), choice: choiceOf(A), command: "official-cli-fixture.exe" } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A), command: "$ROOT/missing-cli.exe" } }, { call: "capture", input: { ...input(A), choice: choiceOf(A), command: "$ROOT/workspace" } }] },
  { label: "the runtime named by the environment", fs: [], calls: [
    { call: "capture", name: "e", input: { ...input(A), choice: choiceOf(A), command: undefined, env: { CODEVALANCHE_CLAUDE_CLI_PATH: CMD } } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A), command: undefined } }] },
])
add("policy-and-identity", [
  { label: "capture for each", fs: base, calls: [{ call: "capture", name: "a", input: { ...input(A), choice: choiceOf(A) } }, { call: "capture", name: "b", input: { ...input(B), choice: choiceOf(B) } }] },
  { label: "the subject of one changes", fs: [["write", `claude-account-profiles/${B.profile}/.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: "changed@fixture.invalid" } }), 0o600]],
    calls: [{ call: "assert", name: "b" }, { call: "assert", name: "a" }, { call: "observe", input: input(B) }] },
  { label: "next runs are disabled for the other", fs: managedStore([record(A.connection, `profile:claude-code:${A.profile}`, { enabledForNewRuns: false, revision: 2 })]),
    calls: [{ call: "assert", name: "a" }, { call: "capture", input: { ...input(A), choice: choiceOf(A) } }, { call: "observe", input: input(A) }] },
  { label: "enabled again at a newer revision", fs: managedStore([record(A.connection, `profile:claude-code:${A.profile}`, { enabledForNewRuns: true, revision: 3 })]),
    calls: [{ call: "assert", name: "a" }, { call: "capture", name: "a3", input: { ...input(A), choice: choiceOf(A) } }, { call: "assert", name: "a3" }] },
  { label: "detached", fs: managedStore([record(A.connection, `profile:claude-code:${A.profile}`, { detached: true })]), calls: [{ call: "assert", name: "a3" }, { call: "capture", input: { ...input(A), choice: choiceOf(A) } }] },
  { label: "a record bound to another source", fs: managedStore([record(A.connection, `profile:claude-code:${B.profile}`)]), calls: [{ call: "capture", input: { ...input(A), choice: choiceOf(A) } }] },
  { label: "an invalid store", fs: [["write", "managed-connection-configuration/state.json", "{", 0o600]], calls: [{ call: "capture", input: { ...input(B), choice: choiceOf(B) } }] },
  { label: "signed out", fs: [["rm", "managed-connection-configuration"], ["rm", "managed-connection-configuration.anchor.json"], ["rm", `claude-account-profiles/${B.profile}/.credentials.json`]],
    calls: [{ call: "capture", input: { ...input(B), choice: choiceOf(B) } }, { call: "observe", input: input(B) }] },
  { label: "no subject", fs: [["rm", `claude-account-profiles/${B.profile}/.claude.json`], ["write", `claude-account-profiles/${B.profile}/.credentials.json`, "x", 0o600]],
    calls: [{ call: "capture", input: { ...input(B), choice: choiceOf(B) } }] },
])
add("choices", [
  { label: "every shape of choice", fs: base, calls: [
    ...[null, undefined, "agent_default", 5, [], {}, { kind: "agent_default" }, { ...choiceOf(A), extra: 1 }, { ...choiceOf(A), modelId: "injected" }, { ...choiceOf(A), kind: "other" },
      { ...choiceOf(A), connectionId: "" }, { ...choiceOf(A), connectionId: ` ${A.connection}` }, { ...choiceOf(A), connectionId: "x".repeat(129) }, { ...choiceOf(A), driverId: "nope" },
      { ...choiceOf(A), harnessId: "nope" }, { ...choiceOf(A), harnessConnectionId: id(1) }, { ...choiceOf(A), nativeDefaultRef: "" }, { ...choiceOf(A), nativeDefaultRef: 5 },
      { ...choiceOf(A), configurationRevision: 0 }, { ...choiceOf(A), configurationRevision: 1.5 }, { ...choiceOf(A), options: [] }, { ...choiceOf(A), options: null }, { ...choiceOf(A), options: { a: 1, b: { c: [1, 2] } } },
      { ...choiceOf(A), driverId: "codex", harnessId: "codex" }, { ...choiceOf(A), driverId: "anthropic-cli", harnessId: "codex" }, { ...choiceOf(A), harnessId: "zcode" }]
      .map((choice): Call => ({ call: "capture", input: { ...input(A), choice } })),
    { call: "capture", raw: '{"kind":"agent_default","connectionId":"%A","driverId":"anthropic-cli","harnessId":"claude-code","options":{"__proto__":{"polluted":true},"k":"v"}}' },
    { call: "capture", input: { ...input(A), choice: choiceOf(A), driverId: "codex", harnessId: "codex" } },
    { call: "capture", input: { ...input(A), choice: choiceOf(A), harnessId: "codex" } },
    { call: "capture", input: { ...input(A), choice: choiceOf(CODEX), connectionId: CODEX.connection } },
  ] },
])
add("codex", [
  { label: "a codex account is a target but has no sign-in here", fs: [["account", "codex", CODEX.profile, CODEX.connection]], calls: [
    { call: "observe", input: { choice: null, connectionId: CODEX.connection, driverId: "codex", harnessId: "codex", command: CMD } },
    { call: "capture", input: { choice: { kind: "agent_default", connectionId: CODEX.connection, driverId: "codex", harnessId: "codex" }, connectionId: CODEX.connection, driverId: "codex", harnessId: "codex", command: CMD } }] },
])

// -- the player --------------------------------------------------------------
const FIXED_ROOT = "/tmp/l5e-default-fixture"
function applyFs(rootDir: string, op: Op) {
  const dir = path.join(rootDir, "user")
  const sub = (p: string) => String(p).replaceAll("$ROOT", rootDir).replaceAll("$U", dir)
  const abs = (p: string) => { const s = sub(p); return s.startsWith("/") ? s : path.join(dir, s) }
  const [kind, a, b, c] = op as [string, any, any, any]
  switch (kind) {
    case "mkdir": fs.mkdirSync(abs(a), { recursive: true }); fs.chmodSync(abs(a), b ?? 0o700); break
    case "write": fs.mkdirSync(path.dirname(abs(a)), { recursive: true }); fs.writeFileSync(abs(a), b); fs.chmodSync(abs(a), c ?? 0o600); break
    case "rm": fs.rmSync(abs(a), { recursive: true, force: true }); break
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
const subIn = (value: any, rootDir: string): any => typeof value === "string" ? value.replaceAll("$ROOT", rootDir).replaceAll("$U", path.join(rootDir, "user"))
  : Array.isArray(value) ? value.map(v => subIn(v, rootDir)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, subIn(v, rootDir)])) : value
const scrub = (value: any, rootDir: string): any => JSON.parse(JSON.stringify(value).split(rootDir).join("$ROOT"))
const message = (error: any) => String(error?.message ?? error)

for (const c of cases) {
  const rootDir = path.join(FIXED_ROOT, c.id)
  fs.rmSync(rootDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(rootDir, "user"), { recursive: true }); fs.chmodSync(path.join(rootDir, "user"), 0o700)
  const user = path.join(rootDir, "user")
  const leases = new Map<string, any>()
  for (const step of c.steps) {
    for (const op of step.fs ?? []) applyFs(rootDir, op)
    const results: Json[] = []
    for (const call of step.calls ?? []) {
      const env = (extra: Json = {}) => ({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: user, ...subIn(extra, rootDir) })
      const given = call.raw ? { choice: JSON.parse(call.raw.replace("%A", A.connection)), connectionId: A.connection, driverId: "anthropic-cli", harnessId: "claude-code", command: CMD } : call.input
      const resolved = subIn(given ?? {}, rootDir)
      if (given && "choice" in given && given.choice === undefined) delete resolved.choice
      const { env: extra, ...rest } = resolved
      try {
        if (call.call === "observe") {
          results.push({ ok: api.observeCodevalancheDesktopNativeDefaultChoice({ connectionId: rest.connectionId, driverId: rest.driverId, harnessId: rest.harnessId, env: env(extra), command: rest.command }) })
        } else if (call.call === "capture") {
          const lease = api.captureCodevalancheDesktopNativeDefaultRun({ choice: rest.choice, driverId: rest.driverId, harnessId: rest.harnessId, env: env(extra), workspaceRoot: rest.workspaceRoot, command: rest.command })
          if (call.name) leases.set(call.name, lease)
          results.push({ ok: { connectionId: lease.connectionId, choice: lease.choice, legacyConnectionId: lease.legacyConnectionId, sourceReference: lease.sourceReference,
            accountScope: lease.accountScope, env: lease.env, frozen: Object.isFrozen(lease.env) && Object.isFrozen(lease.choice) } })
        } else {
          leases.get(call.name!).assertCurrent()
          results.push({ ok: true })
        }
      } catch (error) { results.push({ error: message(error) }) }
    }
    c.results.push(scrub(results, rootDir))
  }
  fs.rmSync(rootDir, { recursive: true, force: true })
}
fs.writeFileSync(OUT, JSON.stringify({ root: FIXED_ROOT, cases }, null, 1) + "\n")
console.log(`wrote ${cases.length} cases, ${cases.reduce((n, c) => n + c.results.flat().length, 0)} calls to ${path.relative(root, OUT)}`)
