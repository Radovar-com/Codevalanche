/**
 * A fresh, EMPTY test profile per probe — never a copy of anyone's profile.
 *
 * Every root the sidecar can write to is declared inside one temporary
 * directory, and so are the Windows locations a missing root would fall back
 * to (APPDATA, LOCALAPPDATA, USERPROFILE/HOME, TEMP). A fallback that ignored a
 * declared root would therefore still land inside the probe's directory, where
 * `proveIsolation` finds it, instead of in the person's real profile.
 *
 * Nothing here reads, copies or names the real profile's contents. The only
 * secret written is a random session secret for THIS profile, in the exact
 * place the desktop shell keeps its own (`user-data/auth/codevalanche-session-secret`).
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** The real profile, named ONLY so the isolation proof can assert nothing points at it. */
function realProfileLocations() {
  const out = []
  for (const key of ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]) {
    const value = process.env[key]?.trim()
    if (value) out.push(path.resolve(value))
  }
  const home = os.homedir()
  if (home) out.push(path.resolve(home))
  return [...new Set(out)]
}

export function isInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * Creates `<runRoot>/<name>/` from nothing. Refuses a directory that already
 * exists unless it is inside `runRoot` (it is then a previous run of the same
 * probe and is removed first).
 */
export function createProbeProfile({ runRoot, name }) {
  if (!path.isAbsolute(runRoot)) throw new Error("probe_run_root_absolute_required")
  const root = path.join(runRoot, name)
  if (!isInside(runRoot, root)) throw new Error("probe_profile_escapes_run_root")
  removeExistingProbeTree(root)
  const home = path.join(root, "home")
  const layout = {
    root,
    home,
    appData: path.join(home, "AppData", "Roaming"),
    localAppData: path.join(home, "AppData", "Local"),
    temp: path.join(root, "tmp"),
    userData: path.join(root, "user-data"),
    // The same places the shell derives from the profile (sidecar.rs):
    // `<userData>/.creator-workspaces`, `<userData>/agent-events-v2`, `<userData>/audit-chain`.
    workspaceStore: path.join(root, "user-data", ".creator-workspaces"),
    eventLog: path.join(root, "user-data", "agent-events-v2"),
    auditChain: path.join(root, "user-data", "audit-chain"),
    projects: path.join(root, "projects"),
    usage: path.join(root, "usage"),
    harness: path.join(root, "harness"),
    logs: path.join(root, "logs"),
  }
  for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true })
  const secretPath = path.join(layout.userData, "auth", "codevalanche-session-secret")
  fs.mkdirSync(path.dirname(secretPath), { recursive: true })
  fs.writeFileSync(secretPath, `${crypto.randomBytes(32).toString("hex")}\n`, { encoding: "utf8", mode: 0o600 })
  return { ...layout, sessionSecretPath: secretPath, settingsPath: path.join(layout.userData, "settings.json") }
}

function removeExistingProbeTree(root) {
  if (!fs.existsSync(root)) return
  const entries = []
  const inspect = current => {
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error("probe_profile_reparse_refused")
    if (stat.isDirectory()) for (const entry of fs.readdirSync(current)) inspect(path.join(current, entry))
    entries.push({ current, directory: stat.isDirectory() })
  }
  inspect(root)
  for (const { current, directory } of entries) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error("probe_profile_reparse_refused")
    if (directory) fs.rmdirSync(current)
    else fs.unlinkSync(current)
  }
}

/** The environment that points the product at the profile and nowhere else. */
export function profileEnvironment(profile) {
  return {
    // Windows fallbacks, redirected so a root the product forgot to honour
    // still cannot reach the real profile.
    USERPROFILE: profile.home,
    HOME: profile.home,
    APPDATA: profile.appData,
    LOCALAPPDATA: profile.localAppData,
    TEMP: profile.temp,
    TMP: profile.temp,
    CODEX_HOME: path.join(profile.harness, "codex"),
    CLAUDE_CONFIG_DIR: path.join(profile.harness, "claude"),
    DISABLE_AUTOUPDATER: "1",
    // The product's own declared roots.
    // No CODEVALANCHE_DESKTOP_SETTINGS_PATH: the shell sets it only for a
    // legacy settings location; without it `<userData>/settings.json` is the
    // canonical first-run file the Settings route may create.
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile.userData,
    CODEVALANCHE_WORKSPACE_ROOT: profile.workspaceStore,
    // Local owner, as a Guest install runs; no account service is contacted.
    CODEVALANCHE_ACCOUNTS_ENABLED: "0",
    CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY: "local-owner",
    CODEVALANCHE_AGENT_WORKSPACE_ROOT: profile.projects,
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: profile.eventLog,
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1",
    CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: profile.auditChain,
    AI_USAGE_LEDGER_ROOT: profile.usage,
  }
}

/** Keys whose values are product inputs the probe reads but never writes. */
const READ_ONLY_INPUT_KEYS = new Set([
  "CODEVALANCHE_DESKTOP_NODE_EXECUTABLE",
  "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
  "CODEVALANCHE_CLAUDE_CLI_PATH",
])

/**
 * Checked BEFORE the server starts: every path-valued variable that can name a
 * place to write is inside the profile, and nothing names the real profile.
 */
export function assertEnvironmentIsolated(profile, env) {
  const problems = []
  const real = realProfileLocations()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || !value) continue
    const looksLikePath = path.isAbsolute(value) || /^[a-z]:[\\/]/iu.test(value)
    if (!looksLikePath) continue
    const pathValued = key.startsWith("CODEVALANCHE_") || key.startsWith("AI_USAGE_")
      || ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].includes(key)
    if (!pathValued || READ_ONLY_INPUT_KEYS.has(key)) continue
    if (!isInside(profile.root, value)) problems.push(`${key} points outside the probe profile: ${value}`)
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue
    for (const location of real) {
      if (location && (value === location || value.toLowerCase().startsWith(`${location.toLowerCase()}\\appdata\\roaming\\creator-desktop`))) {
        problems.push(`${key} names the real profile location ${location}`)
      }
    }
  }
  if (problems.length) throw new Error(`probe_isolation_refused:\n${problems.join("\n")}`)
  return { checkedKeys: Object.keys(env).length, realLocationsExcluded: real }
}

/**
 * Checked AFTER a flow: the durable state the flow produced was written INTO
 * the profile (journal, workspace store, settings), and the default-profile
 * fallback directory under the redirected APPDATA was never created.
 */
export function proveIsolation(profile, { expectRunIds = [] } = {}) {
  const journal = path.join(profile.eventLog, "events.jsonl")
  const journalText = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : ""
  const runsInJournal = expectRunIds.filter((runId) => journalText.includes(`"runId":"${runId}"`))
  const defaultFallback = path.join(profile.appData, "creator-desktop")
  const workspaceEntries = fs.existsSync(profile.workspaceStore) ? fs.readdirSync(profile.workspaceStore) : []
  const proof = {
    profileRoot: profile.root,
    journal: { path: journal, exists: fs.existsSync(journal), bytes: journalText.length, runsFound: runsInJournal },
    workspaceStoreEntries: workspaceEntries.length,
    settingsWritten: fs.existsSync(profile.settingsPath),
    defaultProfileFallbackCreated: fs.existsSync(defaultFallback),
  }
  proof.ok = proof.journal.exists
    && runsInJournal.length === expectRunIds.length
    && workspaceEntries.length > 0
    && proof.defaultProfileFallbackCreated === false
  return proof
}
