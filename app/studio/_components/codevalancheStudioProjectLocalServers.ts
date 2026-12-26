import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheDesktopLocalServersRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { parseCodevalancheLocalBrowserReachabilityTarget } from "@/lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"
import type { CodevalancheLocalServerProcess, CodevalancheLocalServersResponse, CodevalancheWorkspaceLaunchServerRow } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { resolveCodevalancheDesktopPtyBridge, type CodevalancheDesktopPtyBridge } from "@/lib/desktop/codevalancheDesktopPtyClient"
import { stripCodevalancheAnsiEscapes } from "./codevalancheStudioAssistantCodeHighlight"
import { isCodevalancheStudioHttpBrowserUrl } from "./CodevalancheStudioBrowserPanelModel"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { listCodevalancheAgentRunServerUrls } from "./codevalancheAgentRunStepsStore"
import { readCodevalancheStudioLaunchCommand, type LaunchCommand } from "./codevalancheStudioLaunchCommand.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const MAX_TERMINAL_SESSIONS = 8
const MAX_TERMINAL_CANDIDATES = 8
const MAX_REPLAY_BYTES = 64 * 1024
const MAX_PARTIAL_LINE = 4096

type ProjectLocalServerRow = {
  id: string
  label: string
  detail: string
  url: string | null
  ports: readonly number[]
  /** The program listening on the port (`node.exe`), when the system names exactly one. */
  processName?: string | null
}

export type ProjectLocalServerLaunchRow = CodevalancheWorkspaceLaunchServerRow & {
  readonly processName?: string | null
  /** How launch.json starts it; null when it does not say. Absent where this window cannot start it. */
  readonly command?: LaunchCommand | null
}
type LaunchDeclaration = Omit<ProjectLocalServerLaunchRow, "running" | "processName">

export type ProjectLocalServerObservation = {
  servers: ProjectLocalServerRow[]
  launchServers: readonly ProjectLocalServerLaunchRow[]
  autoOpenUrl: string | null
  failed: boolean
}

type TerminalObservation = { cursor: number; partialLine: string; urls: string[] }

/** Use server startup output, rather than echoed commands or arbitrary URLs printed by a task. */
function readCodevalancheStudioTerminalServerUrls(output: string): string[] {
  const text = stripCodevalancheAnsiEscapes(output.slice(-(MAX_REPLAY_BYTES + MAX_PARTIAL_LINE)))
  const urls = new Set<string>()
  for (const line of text.split(/\r\n|\n|\r/u).slice(0, -1).reverse()) {
    const matched = /^(?:[^\p{L}\p{N}]*)(?:(?:local(?: url)?\s*:\s*)|(?:(?:server\s+)?(?:listening|running|started|serving)(?:\s+(?:on|at))?\s*:?\s+))(https?:\/\/[^\s<>"'\x60]+)\/?$/iu.exec(line.trim())
    const candidate = matched?.[1]
    if (!candidate || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?=[/?#]|$)/iu.test(candidate)) continue
    if (!parseCodevalancheLocalBrowserReachabilityTarget(candidate)) continue
    urls.add(new URL(candidate).href)
    if (urls.size === MAX_TERMINAL_CANDIDATES) break
  }
  return [...urls]
}

async function readTerminalUrls(
  bridge: CodevalancheDesktopPtyBridge | null, workspaceId: string, seen: Map<string, TerminalObservation>, signal: AbortSignal,
): Promise<string[]> {
  if (!bridge) return []
  const directory = await bridge.list()
  if (!directory.ok) throw new CodevalancheStudioError("preview_terminal_directory_failed")
  if (signal.aborted) return []
  const sessions = (directory.sessions ?? [])
    .filter((session) => session.workspaceId === workspaceId)
    .slice(-MAX_TERMINAL_SESSIONS)
  const currentIds = new Set(sessions.map((session) => session.sessionId))
  for (const id of seen.keys()) if (!currentIds.has(id)) seen.delete(id)
  const replays = await Promise.all(sessions.map(async (session) => {
    const previous = seen.get(session.sessionId)
    const produced = session.producedBytes
    const retained = session.retainedFromOffset ?? 0
    if (previous && produced === previous.cursor) return previous.urls
    const offset = Math.max(previous?.cursor ?? retained, retained)
    if (produced !== undefined && (produced === offset
      || (!directory.supportsBoundedReplay && produced - offset > MAX_REPLAY_BYTES))) {
      seen.set(session.sessionId, { cursor: produced, partialLine: "", urls: previous?.urls ?? [] })
      return previous?.urls ?? []
    }
    const result = await bridge.replay(session.sessionId, offset, directory.supportsBoundedReplay ? MAX_REPLAY_BYTES : undefined).catch(() => null)
    const replay = result?.ok ? result.replay : null
    if (signal.aborted) return []
    if (!replay || replay.toOffset === null || !["exact", "gap"].includes(replay.status)) return previous?.urls ?? []
    const text = (previous && replay.fromOffset === previous.cursor ? previous.partialLine : "") + replay.data
    const urls = [...new Set([...readCodevalancheStudioTerminalServerUrls(text), ...(previous?.urls ?? [])])].slice(0, MAX_TERMINAL_CANDIDATES)
    const partialLine = text.slice(Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1).slice(-MAX_PARTIAL_LINE)
    seen.set(session.sessionId, { cursor: replay.toOffset, partialLine, urls })
    return urls
  }))
  return [...new Set(replays.flat())].slice(0, MAX_TERMINAL_CANDIDATES)
}

function cleanLocalServerName(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.trim().replace(/\p{Cc}/gu, char => char.charCodeAt(0) <= 0x7f ? "" : char).slice(0, 80)
}

async function readLaunchDeclarations(workspaceId: string, signal: AbortSignal): Promise<LaunchDeclaration[]> {
  const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/files", workspaceId)}?path=.claude%2Flaunch.json`, { cache: "no-store", signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
  if (response.status === 404 || response.status === 422) return []
  if (!response.ok) throw new CodevalancheStudioError("preview_launch_file_read_failed")
  const { content } = await response.json() as { content?: string }
  if (typeof content !== "string") return []
  let configurations: unknown
  try { configurations = JSON.parse(content.replace(/^\uFEFF/u, ""))?.configurations }
  catch { return [] }
  if (!Array.isArray(configurations)) return []
  const rows = new Map<number, LaunchDeclaration>()
  for (const configuration of configurations) {
    const rawPort = configuration?.port
    const port = typeof rawPort === "string" && /^\d{1,5}$/u.test(rawPort) ? Number(rawPort) : rawPort
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || rows.has(port)) continue
    const name = cleanLocalServerName(configuration.name)
    const candidate = typeof configuration.url === "string" ? configuration.url.trim() : null
    const target = candidate && parseCodevalancheLocalBrowserReachabilityTarget(candidate)
    const url = candidate && target && target.port === port ? new URL(candidate).href : `http://localhost:${port}/`
    rows.set(port, { id: `launch-${port}`, name: name || `Port ${port}`, port, url, source: "launch.json",
      command: readCodevalancheStudioLaunchCommand(configuration, port) })
    if (rows.size >= 24) break
  }
  return [...rows.values()]
}

type Reachability = { reachable: boolean; processName: string | null }

async function readReachability(url: string, signal: AbortSignal): Promise<Reachability> {
  const unreachable = { reachable: false, processName: null }
  const target = parseCodevalancheLocalBrowserReachabilityTarget(url)
  if (!target || signal.aborted) return unreachable
  try {
    const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche-desktop/browser-reachability")}?url=${encodeURIComponent(target.origin)}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_500)]),
    })
    if (!response.ok) return unreachable
    const payload = await response.json() as { ok?: boolean; origin?: string; reachable?: boolean; process?: { name?: unknown } }
    if (payload.ok !== true || payload.origin !== target.origin || payload.reachable !== true) return unreachable
    const name = cleanLocalServerName(payload.process?.name)
    return { reachable: true, processName: name || null }
  } catch { return unreachable }
}

function soleUrl(urls: readonly string[]): string | null {
  const unique = [...new Set(urls)]
  return unique.length === 1 ? unique[0]! : null
}

async function readOfficialServers(workspaceId: string, signal: AbortSignal): Promise<ProjectLocalServerObservation> {
  try {
    const { path, method } = codevalancheDesktopLocalServersRequests.GET()
    const response = await requestCodevalancheRoute(`${path}?workspaceId=${encodeURIComponent(workspaceId)}`, { method, cache: "no-store", signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
    if (!response.ok) throw new CodevalancheStudioError("preview_official_list_failed")
    const payload = await response.json() as CodevalancheLocalServersResponse
    if (!payload.ok || !Array.isArray(payload.servers)) throw new CodevalancheStudioError("preview_official_list_failed")
    const launchServers = Array.isArray(payload.launchServers) ? payload.launchServers : []
    const attributed = new Set<string>()
    const attributedPorts = new Set<number>()
    const discovered: readonly CodevalancheLocalServerProcess[] = payload.servers
    const servers = discovered.flatMap((server): ProjectLocalServerRow[] => {
      if (server.workspaceId && server.workspaceId !== workspaceId) return []
      const address = server.addresses.find((candidate) => candidate.url)
      const candidate = address?.url ?? (server.ports[0] ? `http://localhost:${server.ports[0]}/` : null)
      const url = candidate && isCodevalancheStudioHttpBrowserUrl(candidate) ? candidate : null
      const loopback = url ? parseCodevalancheLocalBrowserReachabilityTarget(url) : null
      if (server.workspaceId === workspaceId && address && url && loopback?.port === address.port) {
        attributed.add(url)
        attributedPorts.add(address.port)
      }
      return [{ id: server.id, label: server.displayName, detail: address ? `${address.host}:${address.port}` : server.command,
        url, ports: server.ports }]
    })
    // Fresh listener addresses and positively checked declarations already
    // carry reachability. Legacy tenant-wide PID rows stay manual.
    const declared = launchServers.filter((row) => row.running && !attributedPorts.has(row.port)
      && parseCodevalancheLocalBrowserReachabilityTarget(row.url)?.port === row.port)
    return { servers, launchServers, autoOpenUrl: soleUrl([...attributed, ...declared.map((row) => row.url)]), failed: false }
  } catch {
    return { servers: [], launchServers: [], autoOpenUrl: null, failed: true }
  }
}

/**
 * DRUM-ZI 28 Nov 2026: the servers this project's agent started, as the app
 * read them from the agent's own process group (its helper's Job). Only rows
 * the listing attributes to this project; a tenant-wide row stays out.
 */
async function readAgentServerUrls(workspaceId: string, signal: AbortSignal): Promise<string[]> {
  try {
    const { path, method } = codevalancheDesktopLocalServersRequests.GET()
    const response = await requestCodevalancheRoute(`${path}?workspaceId=${encodeURIComponent(workspaceId)}`, { method, cache: "no-store", signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
    if (!response.ok) return []
    const payload = await response.json() as CodevalancheLocalServersResponse
    if (!payload.ok || !Array.isArray(payload.servers)) return []
    const servers: readonly CodevalancheLocalServerProcess[] = payload.servers
    return servers.flatMap((server) => server.workspaceId === workspaceId
      ? server.addresses.flatMap((address) => address.url && parseCodevalancheLocalBrowserReachabilityTarget(address.url)?.port === address.port ? [address.url] : []).slice(0, 1)
      : [])
  } catch { return [] }
}

async function readDesktopProjectServers(
  bridge: CodevalancheDesktopPtyBridge | null, workspaceId: string, seen: Map<string, TerminalObservation>, signal: AbortSignal,
): Promise<ProjectLocalServerObservation> {
  const [terminal, declared, started] = await Promise.allSettled([
    readTerminalUrls(bridge, workspaceId, seen, signal),
    readLaunchDeclarations(workspaceId, signal),
    readAgentServerUrls(workspaceId, signal),
  ])
  // The servers the project's agent started are found the same way as a
  // terminal's: from its own process group, or an address it printed, shown
  // once the port answers.
  const terminalUrls = terminal.status === "fulfilled" ? terminal.value : []
  // One row per port: a terminal's address first, then the agent's.
  const ports = new Set<number>()
  const urls = [...terminalUrls, ...(started.status === "fulfilled" ? started.value : []),
    ...listCodevalancheAgentRunServerUrls(workspaceId, MAX_TERMINAL_CANDIDATES)]
    .filter((url) => {
      const port = parseCodevalancheLocalBrowserReachabilityTarget(url)?.port
      if (port === undefined || ports.has(port)) return false
      ports.add(port)
      return true
    })
  const declarations = declared.status === "fulfilled" ? declared.value : []
  const reachable = new Map<string, Promise<Reachability>>()
  function check(url: string) {
    const origin = new URL(url).origin
    const checked = reachable.get(origin) ?? readReachability(origin, signal)
    reachable.set(origin, checked)
    return checked
  }
  const [terminalServers, launchServers] = await Promise.all([
    Promise.all(urls.map(async (url) => { const answer = await check(url); return answer.reachable ? { url, processName: answer.processName } : null })),
    Promise.all(declarations.map(async (row) => { const answer = await check(row.url); return { ...row, running: answer.reachable, processName: answer.processName } })),
  ])
  const readyServers = terminalServers.filter((server) => server !== null)
  const ready = readyServers.map((server) => server.url)
  const servers = readyServers.map(({ url, processName }) => {
    const address = new URL(url)
    return { id: url, label: address.host, detail: url, url, ports: [parseCodevalancheLocalBrowserReachabilityTarget(url)!.port], processName }
  })
  return {
    servers, launchServers,
    autoOpenUrl: soleUrl([...ready, ...launchServers.filter((row) => row.running && !servers.some((server) => server.ports.includes(row.port))).map((row) => row.url)]),
    failed: terminal.status === "rejected" || declared.status === "rejected",
  }
}

export function createCodevalancheStudioProjectLocalServerReader(workspaceId: string) {
  const seen = new Map<string, TerminalObservation>()
  return (signal: AbortSignal): Promise<ProjectLocalServerObservation> => {
    const desktop = (globalThis as Record<string, unknown>).codevalancheDesktop
    return desktop
      ? readDesktopProjectServers(resolveCodevalancheDesktopPtyBridge(), workspaceId, seen, signal)
      : readOfficialServers(workspaceId, signal)
  }
}
