/**
 * Starts a dev server the project declares in `.claude/launch.json`, when the
 * person clicks its card on the Browser's start page (owner, 23 Dec 2026).
 *
 * The server runs in an ordinary Terminal session of the project: the host
 * plans it (admitted project, contained folder, governed shell) exactly as for
 * the Terminal's "+", and the command is typed into it. So it has a tab in the
 * conversation's Terminal with its output, the card and the tab both stop it,
 * and it ends with the app like every other shell. Nothing here runs without
 * a click, and the card shows the command before it is clicked.
 *
 * The shell exits when the command does. That is how a failed start is told
 * apart from a slow one, without a time limit.
 */
import type { CodevalancheDesktopPtyBridge } from "../../../lib/desktop/codevalancheDesktopPtyClient.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import { buildCodevalancheStudioLaunchLine, readCodevalancheStudioLaunchFailure, resolveCodevalancheStudioLaunchFolder, type LaunchCommand } from "./codevalancheStudioLaunchCommand.ts"
import {
  buildCodevalancheStudioTerminalConversationKey,
  codevalancheStudioTerminalShellOwners as owners,
} from "./codevalancheStudioTerminalShellOwners.ts"

const STORAGE_KEY = "codevalanche-studio:launch-servers:v1"
const FIRST_OUTPUT_FALLBACK_MS = 1_500
const MAX_FAILURE_OUTPUT_CHARS = 32 * 1024
const VIEWPORT = { cols: 120, rows: 30 }

type LaunchServerFailure = { readonly key: CodevalancheStudioLocaleKey; readonly detail: string | null }
type LaunchServerRun = {
  readonly status: "starting" | "running" | "failed"
  readonly sessionId: string | null
  readonly failure: LaunchServerFailure | null
}

const runs = new Map<string, LaunchServerRun>()
const listeners = new Set<() => void>()
/** What was typed into each shell, to tell its echo from the server's output. */
const typedLines = new Map<string, string>()
let version = 0
let restored = false

const runKey = (workspaceId: string, port: number) => `${workspaceId}\u0000${port}`

/** A reload keeps the shells running, so it keeps which card each belongs to. */
function restore(): void {
  if (restored || typeof window === "undefined") return
  restored = true
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "[]")
    if (!Array.isArray(saved)) return
    for (const entry of saved) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
        runs.set(entry[0], { status: "starting", sessionId: entry[1], failure: null })
      }
    }
  } catch {
    // An unreadable record only loses the cards' Stop; the shells stay in the Terminal.
    runs.clear()
  }
}

function put(key: string, run: LaunchServerRun | null): void {
  if (run) runs.set(key, run)
  else if (!runs.delete(key)) return
  version += 1
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...runs].flatMap(([id, entry]) => entry.sessionId ? [[id, entry.sessionId]] : [])))
  } catch {
    // Kept in memory for this page.
    restored = true
  }
  for (const listener of [...listeners]) listener()
}

export function subscribeCodevalancheStudioLaunchServers(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readCodevalancheStudioLaunchServersVersion(): number {
  return version
}

export function readCodevalancheStudioLaunchServer(workspaceId: string, port: number): LaunchServerRun | null {
  restore()
  return runs.get(runKey(workspaceId, port)) ?? null
}

function typeAtFirstOutput(bridge: CodevalancheDesktopPtyBridge, sessionId: string, text: string): { begin: () => void; cancel: () => void } {
  let done = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const finish = () => {
    done = true
    unsubscribe()
    if (timer !== null) clearTimeout(timer)
  }
  const type = () => {
    if (done) return
    finish()
    void bridge.write(sessionId, text)
  }
  let printed = false
  let started = false
  const unsubscribe = bridge.subscribe((event) => {
    if (event.sessionId !== sessionId) return
    if (event.type === "exit") finish()
    else if (started) type()
    else printed = true
  })
  return {
    begin() {
      started = true
      if (printed) type()
      else if (!done) timer = setTimeout(type, FIRST_OUTPUT_FALLBACK_MS)
    },
    cancel: finish,
  }
}

/** Whether the host confirmed that the shell is closed. */
async function closeShell(bridge: CodevalancheDesktopPtyBridge, sessionId: string): Promise<boolean> {
  try {
    return (await bridge.close(sessionId)).ok
  } catch {
    return false
  }
}

/** The last of what an ended shell printed; nothing when the host no longer has it. The host keeps
 *  a limited record of it and answers a bounded read only for a shell still open, so none is asked. */
async function readShellOutput(bridge: CodevalancheDesktopPtyBridge, sessionId: string): Promise<string> {
  try {
    return ((await bridge.replay(sessionId, 0)).replay?.data ?? "").slice(-MAX_FAILURE_OUTPUT_CHARS)
  } catch {
    return ""
  }
}

/** The person clicked the card of a server that is not running. */
export async function startCodevalancheStudioLaunchServer(input: {
  readonly bridge: CodevalancheDesktopPtyBridge
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly conversationId: string | null
  readonly port: number
  readonly command: LaunchCommand | null
}): Promise<void> {
  restore()
  const { bridge, workspaceId } = input
  const key = runKey(workspaceId, input.port)
  const existing = runs.get(key)
  if (existing && existing.status !== "failed") return
  const fail = (name: "browserServerNoCommand" | "browserServerCouldNotStart") =>
    put(key, { status: "failed", sessionId: null, failure: { key: `studio.remaining.${name}`, detail: null } })
  const command = input.command
  if (!command) return fail("browserServerNoCommand")
  const starting: LaunchServerRun = { status: "starting", sessionId: null, failure: null }
  put(key, starting)
  // A New task that becomes a conversation meanwhile takes the server's shell with it.
  const ticket = owners.beginClaim(buildCodevalancheStudioTerminalConversationKey(workspaceId, input.conversationId))
  let sessionId: string | null = null
  let typing: ReturnType<typeof typeAtFirstOutput> | null = null
  try {
    const cwd = resolveCodevalancheStudioLaunchFolder(command.cwd, input.workspaceRoot)
    const planned = await bridge.plan({ workspaceRoot: input.workspaceRoot, workspaceId, ...(cwd ? { cwd } : {}) })
      .finally(() => owners.settleClaim(ticket))
    sessionId = planned.sessionId ?? null
    const line = planned.plan ? buildCodevalancheStudioLaunchLine(command, planned.plan.shell) : null
    // Stopped, or the host said no.
    if (!planned.ok || !sessionId || !line || planned.plan?.risk !== "allow" || runs.get(key) !== starting) {
      if (sessionId) await closeShell(bridge, sessionId)
      if (runs.get(key) === starting) fail("browserServerCouldNotStart")
      return
    }
    owners.claim(owners.resolveClaim(ticket), sessionId)
    typing = typeAtFirstOutput(bridge, sessionId, `${line}\r`)
    const started = await bridge.start({ sessionId, ...VIEWPORT })
    if (!started.ok || runs.get(key) !== starting) {
      typing.cancel()
      owners.release([sessionId])
      await closeShell(bridge, sessionId)
      if (runs.get(key) === starting) fail("browserServerCouldNotStart")
      return
    }
    typedLines.set(sessionId, line)
    typing.begin()
    put(key, { ...starting, sessionId })
  } catch {
    typing?.cancel()
    if (sessionId) {
      owners.release([sessionId])
      await closeShell(bridge, sessionId)
    }
    if (runs.get(key) === starting) fail("browserServerCouldNotStart")
  }
}

/** Stops the server and everything it started: its shell is closed, as from the Terminal's tab. */
export async function stopCodevalancheStudioLaunchServer(bridge: CodevalancheDesktopPtyBridge, workspaceId: string, port: number): Promise<void> {
  const key = runKey(workspaceId, port)
  const run = runs.get(key)
  if (!run) return
  if (run.sessionId) {
    // Not confirmed: the card keeps its Stop, so nothing is left running out of sight.
    if (!await closeShell(bridge, run.sessionId)) return
    owners.release([run.sessionId])
    typedLines.delete(run.sessionId)
  }
  if (runs.get(key) === run) put(key, null)
}

/** Brings the project's started servers up to date with the host's shells and the ports that answer. */
export async function observeCodevalancheStudioLaunchServers(input: {
  readonly bridge: CodevalancheDesktopPtyBridge
  readonly workspaceId: string
  readonly runningPorts: ReadonlySet<number>
}): Promise<void> {
  restore()
  const prefix = `${input.workspaceId}\u0000`
  const watched = [...runs].filter(([key, run]) => key.startsWith(prefix) && run.sessionId !== null)
  if (watched.length === 0) return
  let directory: Awaited<ReturnType<CodevalancheDesktopPtyBridge["list"]>>
  try {
    directory = await input.bridge.list()
  } catch {
    return
  }
  if (!directory.ok) return
  for (const [key, run] of watched) {
    const sessionId = run.sessionId!
    const answers = input.runningPorts.has(Number(key.slice(prefix.length)))
    if (directory.sessions?.some((session) => session.sessionId === sessionId)) {
      const status = answers ? "running" : run.status
      if (status !== run.status && runs.get(key) === run) put(key, { ...run, status })
      continue
    }
    const ended = directory.ended?.find((session) => session.sessionId === sessionId)
    // It had been running, the person closed its tab, or something else serves the port: nothing failed.
    if (run.status === "running" || ended?.closedByUser || answers) {
      if (runs.get(key) === run) put(key, null)
      continue
    }
    const printed = await readShellOutput(input.bridge, sessionId)
    if (runs.get(key) !== run) continue
    put(key, {
      status: "failed",
      sessionId: null,
      failure: { key: "studio.remaining.browserServerStoppedEarly", detail: readCodevalancheStudioLaunchFailure(printed, typedLines.get(sessionId) ?? "") },
    })
    typedLines.delete(sessionId)
  }
}
