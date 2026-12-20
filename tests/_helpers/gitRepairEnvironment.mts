import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after } from "node:test"

// Set locators before product imports. Fixtures must never consult the user's
// Git identity, application profile, usage ledger or workspace registry.
const root = mkdtempSync(path.join(os.tmpdir(), "git-repair-env-"))
const locators = {
  HOME: path.join(root, "home"),
  USERPROFILE: path.join(root, "home"),
  APPDATA: path.join(root, "appdata"),
  LOCALAPPDATA: path.join(root, "localappdata"),
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "profile"),
  CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
  CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
  GIT_CONFIG_NOSYSTEM: "1",
}
for (const [key, value] of Object.entries(locators)) {
  if (key !== "GIT_CONFIG_NOSYSTEM" && !value.endsWith(".json")) mkdirSync(value, { recursive: true })
  process.env[key] = value
}
delete process.env.GIT_CONFIG_GLOBAL
delete process.env.XDG_CONFIG_HOME
writeFileSync(path.join(locators.HOME, ".gitconfig"), "[core]\n\tautocrlf = false\n")
after(() => rmSync(root, { recursive: true, force: true }))
