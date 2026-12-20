// L3 hunt helper: an isolated profile and the session test helpers. The route handlers it once called went with the Node API routes.
//
// Isolation (never touches the owner's real profile): every locator the product reads is pointed at a data root
// under the scratch directory BEFORE any product module is imported. Call isolateEnvironment() first. The
// workspace store needs the Rust kernel host for atomic writes; this worktree has no native build, so the binary
// built from the same source in the main checkout is only EXECUTED (never written).
import { mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const KERNEL_HOST =
  process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH

export type HarnessEnvironment = {
  readonly root: string
  readonly workspaceRoot: string
  readonly profile: string
  readonly projectRoot: string
  readonly home: string
}

export function isolateEnvironment(root: string): HarnessEnvironment {
  const env = process.env as Record<string, string | undefined>
  for (const name of Object.keys(env)) {
    if (/^(CODEVALANCHE_|CREATOR_|NEXT_PUBLIC_)/.test(name) || /(^|_)(API_KEY|TOKEN|CLIENT_SECRET)$/.test(name)) delete env[name]
  }
  const dirs = {
    workspaces: path.join(root, "workspaces"),
    profile: path.join(root, "profile"),
    events: path.join(root, "events"),
    audit: path.join(root, "audit"),
    usage: path.join(root, "usage"),
    home: path.join(root, "home"),
    appdata: path.join(root, "home", "AppData", "Roaming"),
    localappdata: path.join(root, "home", "AppData", "Local"),
    codex: path.join(root, "codex-home"),
    claude: path.join(root, "claude-home"),
    project: path.join(root, "project"),
    tmp: path.join(root, "tmp"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  Object.assign(env, {
    ...(KERNEL_HOST ? { CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: KERNEL_HOST } : {}),
    NODE_ENV: "test",
    CODEVALANCHE_IDENTITY_ADAPTER: "local-dev",
    CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY: "1",
    CODEVALANCHE_SESSION_SECRET: "l3-hunt-synthetic-session-secret-20261001-0123456789",
    CODEVALANCHE_WORKSPACE_ROOT: dirs.workspaces,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: dirs.profile,
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dirs.usage, "usage.json"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: dirs.events,
    CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: dirs.audit,
    CODEVALANCHE_MANAGED_ENGINE_DISABLE_SIDECAR: "1",
    CODEVALANCHE_DEV_REQUIRE_ISOLATION: "1",
    CODEX_HOME: dirs.codex,
    CLAUDE_CONFIG_DIR: dirs.claude,
    AI_USAGE_LEDGER_ROOT: dirs.usage,
    USERPROFILE: dirs.home,
    HOME: dirs.home,
    APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
  })
  return { root, workspaceRoot: dirs.workspaces, profile: dirs.profile, projectRoot: dirs.project, home: dirs.home }
}


let helperModule: any = null

export async function loadSessionHelpers() {
  if (helperModule) return helperModule
  helperModule = await import(pathToFileURL(path.join(WORKTREE, "tests", "_helpers", "sessionTestHelpers.mts")).href)
  helperModule.registerRepositoryImportResolution()
  return helperModule
}
