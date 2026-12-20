/**
 * Codex's own ELEVATED Windows sandbox, used the way native Codex uses it.
 *
 * WHY. Under `:read-only` + `on-request`, an approved `apply_patch` grants
 * write on the target file's parent folder only. Codex's UNELEVATED
 * restricted-token sandbox cannot enforce such a split writable-root set
 * ("cannot enforce split writable root sets directly; refusing to run
 * unsandboxed"), so an approved delete/add/update inside a SUBFOLDER of the
 * workspace failed, while the same change directly in the workspace worked.
 * Codex's ELEVATED Windows sandbox enforces split sets. Owner decision
 * (19 Oct 2026, option 1): use it.
 *
 * WHAT NATIVE CODEX 0.162.1 DOES (read from its own app-server protocol,
 * `codex app-server generate-ts`, and its binary):
 *  - The setting is `[windows] sandbox = "elevated"` (`unelevated` / `mxc` are
 *    the other values).
 *  - The one-time admin setup is `windowsSandbox/setupStart { mode: "elevated" }`
 *    (CLI equivalent: `codex sandbox setup --elevated --current-user`). It runs
 *    `codex-windows-sandbox-setup.exe` behind Windows' own UAC prompt, answers
 *    `{ started }`, ends with the `windowsSandbox/setupCompleted { mode,
 *    success, error }` notification, and on success writes
 *    `windows.sandbox = "elevated"` into that CODEX_HOME's config.toml.
 *  - Completion is per CODEX_HOME: `<CODEX_HOME>/.sandbox/setup_marker.json`
 *    plus `<CODEX_HOME>/.sandbox-secrets/sandbox_users.json` (the two Windows
 *    sandbox accounts themselves are machine-wide). `windowsSandbox/readiness`
 *    answers `ready | notConfigured | updateRequired` for the mode the config
 *    selects; we never re-derive that verdict from the files.
 *
 * OUR RULE. A run follows the person's own Codex: when their Codex config
 * selects `elevated` AND Codex itself says that setup is `ready`, threads we
 * start carry `windows.sandbox = "elevated"`. The generated homes (local
 * models, API key) see the person's completed setup through two directory
 * junctions to those same two state folders, so no second setup or second
 * UAC prompt is ever needed. Anything else — another OS, no setup, an outdated
 * setup, a config that chose another mode — changes nothing.
 */

import { lstat, mkdir, stat, symlink } from "node:fs/promises"
import path from "node:path"

import {
  buildCodevalancheDesktopCodexCliAppServerArgs,
  buildCodevalancheDesktopCodexCliAppServerInitializeParams,
} from "./codevalancheDesktopCodexCliAppServerContract.ts"
import {
  createCodevalancheDesktopCodexCliAppServerSession,
  type CodevalancheDesktopCodexCliAppServerSession,
  type CodevalancheDesktopCodexCliAppServerSpawn,
  type CodevalancheDesktopCodexCliTerminateAppServerTree,
} from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import type { CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliCliPin.ts"
import { resolveCodevalancheDesktopCodexHome } from "./codevalancheDesktopCodexHome.ts"
import { createSafeCodevalancheDesktopCodexCliExecutionEnv } from "./codevalancheDesktopSafeExecutionEnv.ts"
import { isRecord } from "../isRecord.ts"

/** The thread config native Codex reads for its Windows sandbox mode. */
export const CODEX_WINDOWS_ELEVATED_SANDBOX_THREAD_CONFIG: Readonly<Record<string, string>> = Object.freeze({ "windows.sandbox": "elevated" })

/** The two per-home folders a completed elevated setup leaves behind. */
const CODEX_WINDOWS_ELEVATED_SANDBOX_STATE_DIRS = Object.freeze([".sandbox", ".sandbox-secrets"] as const)
const SETUP_STATE_FILES = Object.freeze([
  path.join(".sandbox", "setup_marker.json"),
  path.join(".sandbox-secrets", "sandbox_users.json"),
])

export type CodexWindowsSandboxReadiness = "ready" | "notConfigured" | "updateRequired"

/** What Settings shows: set up and in use, never set up, or set up by an older Codex. */
export type CodexWindowsElevatedSandboxState = "ready" | "setupNeeded" | "updateNeeded"

export type CodexWindowsElevatedSandboxStatus = {
  /** The person's own `[windows] sandbox`, or null when their config names none. */
  readonly mode: string | null
  readonly readiness: CodexWindowsSandboxReadiness | null
  readonly state: CodexWindowsElevatedSandboxState
}

type SessionRequester = Pick<CodevalancheDesktopCodexCliAppServerSession, "request">

export type CodexWindowsSandboxAppServerInput = {
  readonly executablePath: string
  readonly trustedRuntime?: CodevalancheDesktopCodexCliTrustedRuntime
  /** Child environment; its CODEX_HOME is the home being asked about. */
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly platform: NodeJS.Platform
  readonly signal?: AbortSignal
  readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
  readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
  readonly timeoutMs?: number
}

const READ_TIMEOUT_MS = 30_000
/** UAC waits for a person; Codex's own TUI says setup "may take a few minutes". */
const SETUP_TIMEOUT_MS = 15 * 60_000

function readReadiness(value: unknown): CodexWindowsSandboxReadiness | null {
  const status = isRecord(value) ? value.status : null
  return status === "ready" || status === "notConfigured" || status === "updateRequired" ? status : null
}

/** The `[windows] sandbox` value of a `config/read` answer. */
export function readCodexConfigWindowsSandboxMode(config: unknown): string | null {
  const windows = isRecord(config) ? config.windows : null
  const mode = isRecord(windows) ? windows.sandbox : null
  return typeof mode === "string" && mode.trim() ? mode.trim() : null
}

export function projectCodexWindowsElevatedSandboxStatus(mode: string | null, readiness: CodexWindowsSandboxReadiness | null): CodexWindowsElevatedSandboxStatus {
  const state: CodexWindowsElevatedSandboxState = mode === "elevated" && readiness === "ready"
    ? "ready"
    : mode === "elevated" && readiness === "updateRequired" ? "updateNeeded" : "setupNeeded"
  return { mode, readiness, state }
}

/** Asks an initialized session for its own config's mode and Codex's readiness verdict. */
export async function readCodexWindowsElevatedSandboxStatus(session: SessionRequester, timeoutMs = READ_TIMEOUT_MS): Promise<CodexWindowsElevatedSandboxStatus> {
  const config = await session.request("config/read", {}, timeoutMs)
  const readiness = await session.request("windowsSandbox/readiness", undefined, timeoutMs)
  return projectCodexWindowsElevatedSandboxStatus(readCodexConfigWindowsSandboxMode(isRecord(config) ? config.config : null), readReadiness(readiness))
}

async function withCodexWindowsSandboxSession<T>(
  input: CodexWindowsSandboxAppServerInput,
  wholeSessionTimeoutMs: number,
  work: (session: CodevalancheDesktopCodexCliAppServerSession, completion: Promise<unknown>) => Promise<T>,
): Promise<T> {
  let settle: (params: unknown) => void = () => {}
  const completion = new Promise<unknown>((resolve) => { settle = resolve })
  const session = await createCodevalancheDesktopCodexCliAppServerSession({
    purpose: "metadata", installApplyPatchShim: false,
    args: buildCodevalancheDesktopCodexCliAppServerArgs(), cwd: input.cwd,
    env: input.env, executablePath: input.executablePath, trustedRuntime: input.trustedRuntime,
    platform: input.platform, signal: input.signal,
    spawnImpl: input.spawnImpl, terminateProcessTree: input.terminateProcessTree,
    wholeSessionTimeoutMs,
    onNotification: (method, params) => { if (method === "windowsSandbox/setupCompleted") settle(params) },
  })
  try {
    await session.request("initialize", buildCodevalancheDesktopCodexCliAppServerInitializeParams())
    session.notify("initialized")
    return await work(session, completion)
  } finally {
    await session.dispose()
  }
}

/** Settings' read: the status of the home named by `input.env.CODEX_HOME`. */
export async function readCodevalancheCodexWindowsElevatedSandboxStatus(input: CodexWindowsSandboxAppServerInput): Promise<CodexWindowsElevatedSandboxStatus> {
  const timeoutMs = input.timeoutMs ?? READ_TIMEOUT_MS
  return withCodexWindowsSandboxSession(input, timeoutMs, (session) => readCodexWindowsElevatedSandboxStatus(session, timeoutMs))
}

export type CodexWindowsElevatedSandboxSetupResult =
  | { readonly ok: true; readonly status: CodexWindowsElevatedSandboxStatus }
  | { readonly ok: false; readonly error: string }

/**
 * Settings' one-time action: Codex's own `windowsSandbox/setupStart`. Codex
 * launches its setup helper, Windows shows its own UAC prompt, and Codex
 * records the result in that home's config. We only wait for its answer.
 */
export async function startCodevalancheCodexWindowsElevatedSandboxSetup(input: CodexWindowsSandboxAppServerInput): Promise<CodexWindowsElevatedSandboxSetupResult> {
  const timeoutMs = input.timeoutMs ?? SETUP_TIMEOUT_MS
  return withCodexWindowsSandboxSession(input, timeoutMs, async (session, completion) => {
    const started = await session.request("windowsSandbox/setupStart", { mode: "elevated" }, READ_TIMEOUT_MS)
    if (!isRecord(started) || started.started !== true) return { ok: false, error: "setup_not_started" }
    const completed = await completion
    if (!isRecord(completed) || completed.success !== true) {
      return { ok: false, error: isRecord(completed) && typeof completed.error === "string" && completed.error.trim() ? completed.error.trim() : "setup_failed" }
    }
    return { ok: true, status: await readCodexWindowsElevatedSandboxStatus(session) }
  })
}

async function fileStamp(file: string): Promise<string> {
  try {
    const info = await stat(file)
    return `${info.size}:${info.mtimeMs}`
  } catch {
    return "absent"
  }
}

const statusCache = new Map<string, Promise<CodexWindowsElevatedSandboxStatus | null>>()

/**
 * The run-time question "does this person's Codex use its elevated sandbox,
 * and is it set up?", answered by Codex itself and remembered until the
 * binary, the config or either setup file changes.
 */
export async function probeCodevalancheCodexWindowsElevatedSandbox(input: CodexWindowsSandboxAppServerInput & { readonly home: string }): Promise<boolean> {
  const stamps = await Promise.all([
    input.executablePath, path.join(input.home, "config.toml"),
    ...SETUP_STATE_FILES.map((file) => path.join(input.home, file)),
  ].map(fileStamp))
  // No setup files means Codex cannot answer "ready": skip the spawn entirely.
  if (stamps.slice(2).includes("absent")) return false
  const key = JSON.stringify([input.executablePath, input.trustedRuntime?.sha256 ?? null, path.resolve(input.home), stamps])
  let pending = statusCache.get(key)
  if (!pending) {
    pending = readCodevalancheCodexWindowsElevatedSandboxStatus({ ...input, env: { ...input.env, CODEX_HOME: input.home } }).catch(() => null)
    statusCache.set(key, pending)
    void pending.then((status) => { if (!status) statusCache.delete(key) })
  }
  return (await pending)?.state === "ready"
}

/** Test seam: forget remembered answers. */
export function resetCodevalancheCodexWindowsElevatedSandboxProbeCache(): void {
  statusCache.clear()
}

/**
 * Lets a generated CODEX_HOME see the person's completed setup: one junction
 * per state folder, pointing at the person's own. Never replaces anything that
 * is already there, and never copies a secret.
 */
export async function shareCodexWindowsElevatedSandboxSetup(input: { readonly sourceHome: string; readonly home: string }): Promise<boolean> {
  if (path.resolve(input.sourceHome) === path.resolve(input.home)) return true
  await mkdir(input.home, { recursive: true })
  for (const name of CODEX_WINDOWS_ELEVATED_SANDBOX_STATE_DIRS) {
    const link = path.join(input.home, name)
    const present = await lstat(link).then(() => true, () => false)
    if (present) continue
    try {
      await symlink(path.join(input.sourceHome, name), link, "junction")
    } catch {
      return false
    }
  }
  return true
}

export type CodexWindowsElevatedSandboxRunInput = {
  readonly platform: NodeJS.Platform
  /** The CODEX_HOME this run's native process uses. */
  readonly runHome: string
  /** The person's own CODEX_HOME. */
  readonly sourceHome: string
  /** True for a home Codevalanche generated (local model, API key). */
  readonly generatedHome: boolean
  readonly probe: (home: string) => Promise<boolean>
  readonly share?: typeof shareCodexWindowsElevatedSandboxSetup
}

/**
 * The thread config a run adds, or null to change nothing. A generated home
 * follows the person's own Codex; any other home follows its own config.
 */
export async function resolveCodexWindowsElevatedSandboxThreadConfig(input: CodexWindowsElevatedSandboxRunInput): Promise<Readonly<Record<string, string>> | null> {
  if (input.platform !== "win32") return null
  const askedHome = input.generatedHome ? input.sourceHome : input.runHome
  if (!await input.probe(askedHome).catch(() => false)) return null
  if (input.generatedHome && !await (input.share ?? shareCodexWindowsElevatedSandboxSetup)({ sourceHome: input.sourceHome, home: input.runHome }).catch(() => false)) return null
  return CODEX_WINDOWS_ELEVATED_SANDBOX_THREAD_CONFIG
}

/**
 * The Codex run's entry point: the homes come from the run's and the person's
 * environments, and the default probe asks the same pinned binary the run
 * spawns. A synthetic transport (tests) with no probe of its own never asks.
 */
export async function resolveCodexRunWindowsElevatedSandbox(input: {
  readonly platform: NodeJS.Platform
  readonly runEnv: Readonly<Record<string, string | undefined>>
  readonly sourceEnv: Readonly<Record<string, string | undefined>>
  readonly generatedHome: boolean
  readonly probe?: (home: string) => Promise<boolean>
  readonly synthetic: boolean
  readonly executablePath: string
  readonly trustedRuntime?: CodevalancheDesktopCodexCliTrustedRuntime | null
  readonly cwd: string
  readonly signal?: AbortSignal
}): Promise<Readonly<Record<string, string>> | null> {
  if (input.platform !== "win32") return null
  const probe = input.probe ?? (input.synthetic ? async () => false : (home: string) => probeCodevalancheCodexWindowsElevatedSandbox({
    home, executablePath: input.executablePath, ...(input.trustedRuntime ? { trustedRuntime: input.trustedRuntime } : {}),
    cwd: input.cwd, platform: input.platform, signal: input.signal,
    env: createSafeCodevalancheDesktopCodexCliExecutionEnv({ ...input.sourceEnv }),
  }))
  return resolveCodexWindowsElevatedSandboxThreadConfig({
    platform: input.platform, generatedHome: input.generatedHome, probe,
    runHome: resolveCodevalancheDesktopCodexHome(input.runEnv), sourceHome: resolveCodevalancheDesktopCodexHome(input.sourceEnv),
  })
}
