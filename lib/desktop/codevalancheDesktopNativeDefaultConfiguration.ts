import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const unavailable = () => new Error("native_default_configuration_unavailable")
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right

/** Private evidence only. No file bytes or paths are returned to a renderer. */
function fileIdentity(file: string, readContent: boolean): unknown {
  let descriptor: number | undefined
  try {
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1)
      || !samePath(realpathSync(file), path.resolve(file)) || readContent && before.size > BigInt(1024 * 1024)) throw unavailable()
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(descriptor, { bigint: true })
    const content = readContent ? hash(readFileSync(descriptor)) : null
    const after = lstatSync(file, { bigint: true })
    for (const current of [opened, after]) {
      if (current.dev !== before.dev || current.ino !== before.ino || current.nlink !== BigInt(1)
        || current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) throw unavailable()
    }
    return [path.resolve(file), before.dev.toString(), before.ino.toString(), before.size.toString(), before.mtimeNs.toString(), before.ctimeNs.toString(), content]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [path.resolve(file), "absent"]
    throw unavailable()
  } finally { if (descriptor !== undefined) closeSync(descriptor) }
}

function directoryIdentity(directory: string): unknown {
  try {
    const info = lstatSync(directory, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync(directory), path.resolve(directory))) throw unavailable()
    return [path.resolve(directory), info.dev.toString(), info.ino.toString()]
  } catch { throw unavailable() }
}

export function nativeDefaultConfigurationFingerprint(input: {
  driverId: "codex" | "anthropic-cli"; home: string; command: string; env: Readonly<Record<string, string | undefined>>
}): string {
  if (!path.isAbsolute(input.command)) throw unavailable()
  const runtime = fileIdentity(input.command, false)
  if ((runtime as unknown[])[1] === "absent") throw unavailable()
  const files = input.driverId === "codex" ? ["config.toml"] : ["settings.json", "settings.local.json"]
  const names = input.driverId === "codex" ? ["CODEX_PROFILE", "CODEX_CONFIG"] : ["ANTHROPIC_MODEL", "CLAUDE_CODE_EFFORT_LEVEL"]
  return hash(JSON.stringify([directoryIdentity(input.home), runtime, files.map(file => fileIdentity(path.join(input.home, file), true)),
    names.map(name => [name, input.env[name] ?? null])]))
}

/** Native per-workspace settings are invocation evidence, never a connection preference. */
export function nativeDefaultWorkspaceFingerprint(workspaceRoot: string | undefined, driverId: "codex" | "anthropic-cli"): string {
  if (workspaceRoot === undefined) return hash("no_workspace")
  if (!path.isAbsolute(workspaceRoot)) throw unavailable()
  const directory = directoryIdentity(workspaceRoot)
  const files = driverId === "codex" ? [path.join(".codex", "config.toml")]
    : [path.join(".claude", "settings.json"), path.join(".claude", "settings.local.json")]
  return hash(JSON.stringify([directory, files.map(file => fileIdentity(path.join(workspaceRoot, file), true))]))
}
