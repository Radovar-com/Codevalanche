// L0: runs the REAL harness binaries (the Codex CLI pinned in the app, and Claude Code) in an ISOLATED scratch
// environment (CODEX_HOME / CLAUDE_CONFIG_DIR / HOME / APPDATA under _qa\bughunt-20261001\L0\), against a FAKE cloud
// backend on loopback. Never touches ~/.codex, ~/.claude, the app's profile directories or any account.
import fs from "node:fs"
import path from "node:path"
import os from "node:os"

export const CODEX_EXE = process.env.L0_CODEX_EXE
  ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Programs", "Creator Desktop", "Codevalanche", "resources", "runtime", "codex-cli", "bin", "codex.exe")
export const CLAUDE_EXE = process.env.L0_CLAUDE_EXE ?? path.join(os.homedir(), ".local", "bin", "claude.exe")
export const SCRATCH_ROOT = process.env.L0_SCRATCH ?? path.join(os.tmpdir(), "native-run-repair")
export const NODE_DIR = path.dirname(process.execPath)

export function scratchDir(label: string): string {
  const dir = path.join(SCRATCH_ROOT, `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** The ONLY environment a real harness child sees: OS keys + scratch locations. No inherited tokens. */
export function isolatedEnv(root: string): Record<string, string> {
  const home = path.join(root, "home")
  fs.mkdirSync(home, { recursive: true })
  return {
    PATH: `${NODE_DIR};${process.env.PATH ?? ""}`,
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
    TEMP: root, TMP: root, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    NO_PROXY: "127.0.0.1,localhost",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "userdata"),
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
  }
}

export function prepareWorkspace(root: string, name = "ws"): string {
  const ws = path.join(root, name)
  fs.mkdirSync(ws, { recursive: true })
  fs.writeFileSync(path.join(ws, "README.md"), "# scratch project\n\nTiny workspace for the L0 hunt.\n")
  fs.writeFileSync(path.join(ws, "hello.txt"), "hello from the scratch workspace\n")
  fs.writeFileSync(path.join(ws, ".env.example"), "API_KEY=your-key-here\nDEBUG=true\nPORT=3000\n")
  return ws
}
