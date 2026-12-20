import os from "node:os"
import path from "node:path"
import type { CodevalancheDesktopOwnedLoginControl } from "./codevalancheDesktopOwnedLoginControl.ts"

export type CodevalancheDesktopNativeLoginSource = "codex-primary" | "claude-primary" | "kimi-primary"
type Environment = Readonly<Record<string, string | undefined>>
type Writer = { control: CodevalancheDesktopOwnedLoginControl; closed: boolean }
const writers = new Map<string, Set<Writer>>()

/** Locator only: source configuration/admission and home custody remain with their owners. */
function writerKey(source: CodevalancheDesktopNativeLoginSource, env: Environment): string | null {
  if (!["codex-primary", "claude-primary", "kimi-primary"].includes(source)) return null
  const configured = source === "codex-primary" ? env.CODEVALANCHE_DESKTOP_CODEX_HOME?.trim() || env.CODEX_HOME?.trim()
    : source === "claude-primary" ? env.CLAUDE_CONFIG_DIR?.trim() : env.KIMI_CODE_HOME?.trim()
  const directory = configured || path.join(
    (source !== "claude-primary" && process.platform === "win32" ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim() || env.USERPROFILE?.trim()) || os.homedir(),
    source === "codex-primary" ? ".codex" : source === "claude-primary" ? ".claude" : ".kimi-code")
  const normalized = path.resolve(directory)
  return `${source}:${process.platform === "win32" ? normalized.toLowerCase() : normalized}`
}

function retainAt(key: string, control: CodevalancheDesktopOwnedLoginControl): void {
  const entry: Writer = { control, closed: false }
  let entries = writers.get(key)
  if (!entries) { entries = new Set(); writers.set(key, entries) }
  if ([...entries].some(entry => entry.control === control)) return
  entries.add(entry)
  void control.closed.then(() => {
    entry.closed = true
    const current = writers.get(key)
    current?.delete(entry)
    if (current?.size === 0) writers.delete(key)
  }, () => { /* A missing close proof remains owned. */ })
}

/** Private server hook, called with the actual spawned child's final environment. */
export function retainCodevalancheDesktopNativeLoginWriter(source: CodevalancheDesktopNativeLoginSource,
  actualChildEnv: Environment, control: CodevalancheDesktopOwnedLoginControl): void {
  const key = writerKey(source, actualChildEnv)
  if (!key) throw new Error("native_login_source_invalid")
  retainAt(key, control)
}

async function barrier(source: CodevalancheDesktopNativeLoginSource, env: Environment, stop: boolean): Promise<boolean> {
  const key = writerKey(source, env)
  if (!key) return false
  const captured = [...(writers.get(key) ?? [])]
  const results = await Promise.all(captured.map(async entry => {
    try { return await (stop ? entry.control.stopOwned() : entry.control.waitOwnedClosed()) && entry.closed }
    catch { return false }
  }))
  // A concurrent new writer is outside this snapshot; it cannot be silently declared closed.
  return results.every(Boolean) && (writers.get(key)?.size ?? 0) === 0
}

/** True certifies close of every captured login writer at this exact resolved source home. */
export function stopCodevalancheDesktopNativeLoginWriter(source: CodevalancheDesktopNativeLoginSource,
  env: Environment = process.env): Promise<boolean> { return barrier(source, env, true) }

/** Read/wait only; no process is searched for, selected or terminated. */
export function waitCodevalancheDesktopNativeLoginWriter(source: CodevalancheDesktopNativeLoginSource,
  env: Environment = process.env): Promise<boolean> { return barrier(source, env, false) }
