import { readFileSync } from "node:fs"
import path from "node:path"

const CLAUDE_SETTINGS_MAX_BYTES = 1024 * 1024

/**
 * #64 (owner law, 100% natural): whether the owner's own Claude Code settings
 * -- user (`$CLAUDE_CONFIG_DIR` or `~/.claude`), project and project-local --
 * set `key` in their `env` block. Claude Code applies that block itself, so a
 * value Codevalanche would add to the child's environment is only ever a
 * default for an owner who set none. The home is the CHILD's, read from the
 * environment it is spawned with, exactly where Claude Code will look; nothing
 * is read when that environment names no home. Unreadable or malformed files
 * count as "not set": the harness reports them itself.
 */
export function claudeOwnerSettingsSetEnv(
  key: string,
  input: { env: Readonly<Record<string, string | undefined>>; workspaceRoot?: string | null; platform?: NodeJS.Platform },
): boolean {
  const platform = input.platform ?? process.platform
  const configDir = input.env.CLAUDE_CONFIG_DIR?.trim()
  const home = (platform === "win32" ? input.env.USERPROFILE : input.env.HOME)?.trim()
  const userDir = configDir || (home ? path.join(home, ".claude") : null)
  const files = [
    userDir ? path.join(userDir, "settings.json") : null,
    input.workspaceRoot ? path.join(input.workspaceRoot, ".claude", "settings.json") : null,
    input.workspaceRoot ? path.join(input.workspaceRoot, ".claude", "settings.local.json") : null,
  ]
  return files.some((file) => file !== null && settingsFileSetsEnv(file, key))
}

function settingsFileSetsEnv(file: string, key: string): boolean {
  try {
    const bytes = readFileSync(file)
    if (bytes.byteLength > CLAUDE_SETTINGS_MAX_BYTES) return false
    const parsed: unknown = JSON.parse(bytes.toString("utf8"))
    if (!parsed || typeof parsed !== "object") return false
    const env = (parsed as { env?: unknown }).env
    if (!env || typeof env !== "object" || Array.isArray(env)) return false
    const value = (env as Record<string, unknown>)[key]
    return (typeof value === "string" && value.trim() !== "") || (typeof value === "number" && Number.isFinite(value))
  } catch {
    return false
  }
}
