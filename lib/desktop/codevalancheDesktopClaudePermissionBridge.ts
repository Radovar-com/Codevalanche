import { SUPABASE_TOOLS, isSupabaseTool, readCodevalancheSupabaseToolRunner } from "./supabase/codevalancheSupabaseToolCatalog.ts"
import { supabaseToolsAvailable } from "./supabase/codevalancheSupabaseService.ts"
import { randomUUID } from "node:crypto"
import { createServer, type Server } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { writeScratchFile } from "../../desktop/bridge/durable-file-io.mjs"
import os from "node:os"
import path from "node:path"
import { prepareCodevalancheProjectsInstalledOffer, observeCodevalancheProjectsInstalledInvocation,
  releaseCodevalancheProjectsInstalledOfferFiles, closeCodevalancheProjectsInstalledOffer } from "./codevalancheDesktopProjectsInstalledOffer.ts"
import { ensureCodevalancheDesktopPrivateDirectory } from "./codevalancheDesktopPrivateDirectory.ts"
import { executeCodevalanchePeerTool, isCodevalanchePeerToolName, listCodevalanchePeerMcpTools, projectCodevalanchePeerMcpResult, type CodevalancheDesktopPeerHost } from "./codevalancheDesktopPeerTools.ts"

import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"
import type { CodevalancheDesktopComputerUseHostPort } from "./codevalancheDesktopComputerUseAuthority.ts"
import { executeCodevalancheBrowserTool, isCodevalancheBrowserToolName, listCodevalancheBrowserMcpTools, projectCodevalancheBrowserMcpResult, type CodevalancheDesktopBrowserHostPort } from "./codevalancheDesktopBrowserTools.ts"
import {
  executeCodevalancheComputerUseTool,
  isCodevalancheComputerUseToolName,
  listCodevalancheComputerUseMcpTools,
  projectCodevalancheComputerUseMcpResult,
} from "./codevalancheDesktopComputerUseTools.ts"
import {
  executeCodevalanchePreviewTool,
  isCodevalanchePreviewToolName,
  listCodevalanchePreviewMcpTools,
  projectCodevalanchePreviewMcpResult,
  type CodevalancheDesktopPreviewHost,
} from "./codevalancheDesktopPreviewTools.ts"
import { spillCodevalancheToolOutput } from "./codevalancheDesktopToolOutputSpill.ts"
import {
  buildCodevalancheToolGuideMcpTool,
  buildCodevalancheToolSummaries,
  CODEVALANCHE_PROGRESSIVE_TOOLS_ENV,
  CODEVALANCHE_TOOL_GUIDE_NAME,
  codevalancheToolGuideClaudeAllowedToolName,
} from "./codevalancheDesktopProgressiveToolDisclosure.ts"
export { isCodevalancheProgressiveToolDisclosureEnabled } from "./codevalancheDesktopProgressiveToolDisclosure.ts"
import {
  executeCodevalancheWakeTool,
  isCodevalancheWakeToolName,
  listCodevalancheWakeMcpTools,
  projectCodevalancheWakeMcpResult,
  type CodevalancheDesktopWakeHost,
} from "./codevalancheDesktopWakeTools.ts"

/**
 * Where this bridge's private material lives (M5).
 *
 * The per-run `mcp.json` carries the run's bearer token in the MCP server's
 * `env` block: whoever reads that file can answer permission requests for the
 * run. `os.tmpdir()` is the wrong home for it — on POSIX it is a world-readable
 * directory shared with every account on the machine, and the 0600 mode on the
 * file is the only thing between the token and them. The profile the desktop
 * already owns is a directory nothing else is invited into; it is also where
 * the Windows launch hardening applies an owner-only ACL.
 *
 * Returns null when no profile is configured (a bare `node` test or a dev shell
 * that never set the locator); the caller then keeps the old temporary
 * directory rather than failing the run.
 */
export function resolveCodevalancheDesktopClaudePermissionPrivateRoot(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(path.resolve(userDataDir), "harness-private")
}

/**
 * The private root, created owner-only, for every harness seam that has to put
 * a secret on disk for a child to read — this bridge's run config and the
 * plugin registry's per-run `mcp.json`.
 *
 * Null when there is no profile to put it in, or when it could not be created:
 * the caller keeps its previous temporary directory rather than failing a run
 * over the location of a file it will delete again.
 */
export async function ensureCodevalancheDesktopHarnessPrivateRoot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const privateRoot = resolveCodevalancheDesktopClaudePermissionPrivateRoot(env)
  if (!privateRoot) return null
  try {
    return await ensureCodevalancheDesktopPrivateDirectory(privateRoot)
  } catch {
    return null
  }
}

async function makePrivateBridgeDirectory(prefix: string): Promise<string> {
  const privateRoot = await ensureCodevalancheDesktopHarnessPrivateRoot()
  // Resolved into one plain string before the call, and the call marked for the
  // tracer: `path.join(privateRoot ?? os.tmpdir(), prefix)` was modelled by the
  // Turbopack file tracer as the pattern `null/<dynamic> | <dynamic>/<dynamic>`,
  // which matched 186 102 files under the project root, copied the Rust
  // target trees into the standalone output (37 GB) and shipped the
  // neutrality verifier itself. Three builds of 12a6c6e68 failed on it.
  // The tracer anchors on the `path.join` call itself, so the ignore goes on
  // its first argument, exactly as codevalancheDesktopClaudeAccountProfiles.ts
  // spells it; on the mkdtemp argument it changed nothing (probes of 19 Sep).
  const base = privateRoot ?? os.tmpdir()
  const directory = path.join(/*turbopackIgnore: true*/ base, prefix)
  return await ensureCodevalancheDesktopPrivateDirectory(await mkdtemp(directory), { fresh: true })
}

/**
 * #56 (owner GO, 11 Oct 2026): this bridge no longer carries permission
 * prompts. Claude Code asks for permission on stdio (`can_use_tool`, answered
 * by `claudeCliStdioPermissionPrompt.ts`); what stays here is the run's own MCP
 * server for the product's tools (Computer Use, the embedded browser, peers,
 * the preview), which Gemini and ZCode runs use too.
 */
export type CodevalancheDesktopClaudePermissionBridgePlan = Readonly<{
  mcpConfigPath: string
  /** The same run-owned stdio server for native protocols that accept MCP entries directly. */
  mcpServer?: Readonly<{ command: string; args: readonly string[]; env: Readonly<Record<string, string>> }>
  /**
   * W6 item 7: tools of this server Claude Code runs without its own prompt —
   * `read_tool_guide` when progressive disclosure is on (reading our own tool
   * text never needs a permission). Absent otherwise.
   */
  preAllowedToolNames?: readonly string[]
  cleanup: () => Promise<void>
  /**
   * F3 (live #14): the run's child outlives it (parked with live background
   * work), and its MCP server keeps this token. The token then stays on the
   * listener after `cleanup`: refused while no run drives the child, served by
   * the handler of the run that adopts it (`route`), dropped on its exit.
   * While a turn the CLI started by itself is handed to its own run (`hold`),
   * its requests wait for that run's handler instead of being refused.
   */
  lease?: () => Readonly<{ route: (plan: unknown) => void; hold: () => void; release: () => Promise<void> }>
}>

/** A parked child's token while no run drives it: refused, as an ended run's token was. */
const PARKED_RUN_ENTRY: ClaudePermissionHandler = {
  handle: async () => { throw new Error("claude_permission_bridge_run_ended") },
}
const PLAN_ENTRIES = new WeakMap<object, ClaudePermissionHandler>()

/**
 * ONE listener and ONE script file per process, shared by every run.
 *
 * Each run used to pay for a `mkdtemp`, a written MCP server script, a fresh
 * `http.Server` and a `listen()` before the CLI could be spawned — per-turn
 * latency on exactly the path the CLI-parity benchmark measures.
 *
 * What is shared is only the TRANSPORT. Routing stays per-run: every run gets
 * its own bearer token, and the token is the sole thing that resolves which run
 * a tool call belongs to. A shared server that guessed the run would either
 * hang a run whose call never arrived or — far worse — hand one run's call (a
 * Computer Use action) to another, so an unrecognised token is refused rather
 * than resolved to whichever run happens to be live.
 */
type ClaudePermissionHandler = {
  readonly handle: (body: string, origin?: { plan: object; current(): boolean }) => Promise<Record<string, unknown>>
}

type CodevalancheClaudePermissionHost = {
  readonly url: string
  readonly scriptPath: string
  readonly tempDir: string
  readonly server: Server
  readonly runs: Map<string, ClaudePermissionHandler>
}

let sharedHost: CodevalancheClaudePermissionHost | null = null
let sharedHostPending: Promise<CodevalancheClaudePermissionHost> | null = null

async function acquireCodevalancheClaudePermissionHost(): Promise<CodevalancheClaudePermissionHost> {
  if (sharedHost) return sharedHost
  // Concurrent runs starting together must not each build a host. The first
  // caller's promise is what everyone awaits.
  if (sharedHostPending) return await sharedHostPending
  sharedHostPending = (async () => {
    const runs = new Map<string, ClaudePermissionHandler>()
    const server = createServer((req, res) => {
      const authorization = req.headers.authorization
      const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : ""
      const entry = token ? runs.get(token) : undefined
      // No token, an unknown token, or a token whose run has ended: refused.
      // Never resolved to another run — that is the whole point of keying by
      // token rather than by "the run using this server".
      if (req.method !== "POST" || !entry) {
        res.writeHead(403).end()
        return
      }
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk) => { body += chunk })
      req.on("end", () => {
        void entry.handle(body).then((result) => {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(result))
        }).catch((error) => {
          res.writeHead(500, { "content-type": "application/json" })
          // #56: no permission travels here any more; a failed tool call says why.
          res.end(JSON.stringify({ message: error instanceof Error ? error.message : "claude_permission_bridge_failed" }))
        })
      })
    })
    // No clock on a tool call. Node's default `requestTimeout` (300 s) is for
    // receiving a request, which is instant here; it is disabled anyway so no
    // future default can end a tool the person is still answering (an
    // application approval for Computer Use waits as long as they take).
    server.requestTimeout = 0
    server.timeout = 0
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === "string") {
      server.close()
      throw new Error("claude_permission_bridge_address_unavailable")
    }
    const tempDir = await makePrivateBridgeDirectory("codevalanche-claude-permission-")
    const scriptPath = path.join(tempDir, "permission-server.mjs")
    await writeScratchFile(scriptPath, CLAUDE_PERMISSION_MCP_SERVER_SOURCE, { encoding: "utf8", mode: 0o600 })
    const host: CodevalancheClaudePermissionHost = {
      url: `http://127.0.0.1:${address.port}/permission`,
      scriptPath,
      tempDir,
      server,
      runs,
    }
    sharedHost = host
    return host
  })()
  try {
    return await sharedHostPending
  } finally {
    sharedHostPending = null
  }
}

async function releaseCodevalancheClaudePermissionHostIfIdle(): Promise<void> {
  const host = sharedHost
  // Reuse must not mean an immortal socket. The last run out closes the door.
  if (!host || host.runs.size > 0) return
  sharedHost = null
  await new Promise<void>((resolve) => {
    host.server.close(() => resolve())
    host.server.closeAllConnections()
  })
  await rm(host.tempDir, { recursive: true, force: true })
}

/** Test seam: drops the shared host so each test starts from nothing. */
export async function __resetCodevalancheDesktopClaudePermissionBridgeHostForTests(): Promise<void> {
  const host = sharedHost
  sharedHost = null
  sharedHostPending = null
  if (!host) return
  host.runs.clear()
  await new Promise<void>((resolve) => {
    host.server.close(() => resolve())
    host.server.closeAllConnections()
  })
  await rm(host.tempDir, { recursive: true, force: true })
}

/** Observability for the reuse contract: one listener, N registered runs. */
export function getCodevalancheDesktopClaudePermissionBridgeHostStats(): {
  listeners: number
  registeredRuns: number
} {
  return { listeners: sharedHost ? 1 : 0, registeredRuns: sharedHost?.runs.size ?? 0 }
}

export async function prepareCodevalancheDesktopClaudePermissionBridge(input: {
  runId: string
  workspaceRoot: string
  emit: CodevalancheAgentRunOwnerStreamEmitter
  signal?: AbortSignal
  computerUseHost?: CodevalancheDesktopComputerUseHostPort
  browserHost?: CodevalancheDesktopBrowserHostPort
  peerHost?: CodevalancheDesktopPeerHost
  /**
   * W2-A04: the product's own preview, so a harness has somewhere to put a
   * long-lived server other than its own process tree. Absent means the tools
   * are not listed at all.
   */
  previewHost?: CodevalancheDesktopPreviewHost
  /** Hosts without an iOS executor can only narrow the existing preview offer. */
  omitIosPreview?: boolean
  /** W6 items 16-17: the agent's own wake-ups and monitors. Absent = not listed. */
  wakeHost?: CodevalancheDesktopWakeHost
  baseSettings?: Readonly<Record<string, unknown>>
  mcpServerName?: string
  /**
   * W6 item 7 (remote feature `progressiveSkills`): list our tools with a
   * one-line description plus `read_tool_guide` for the full text.
   * Absent or false keeps the exact previous list and server env.
   */
  progressiveToolDisclosure?: boolean
}): Promise<CodevalancheDesktopClaudePermissionBridgePlan> {
  // Validate before allocating a token or listener. Only a server-resolved host offers tools.
  const peerTools = structuredClone(input.peerHost ? listCodevalanchePeerMcpTools(input.peerHost) : [])
  const originalProjects = input.peerHost?.projects ? {
    tools: peerTools.filter(tool => input.peerHost!.projects!.tools.some(project => project.name === tool.name)),
    instructions: input.peerHost.projects.instructions,
  } : null
  const previewTools = input.previewHost
    ? listCodevalanchePreviewMcpTools(input.previewHost.androidOffered === true, input.previewHost.vercel === true)
      .filter(tool => input.omitIosPreview !== true || tool.name !== "ios_preview")
    : []
  const originalTools = new Map<string, ReadonlySet<string>>([
    ["peer", new Set(peerTools.map(tool => tool.name))],
    ["computer_use", new Set(input.computerUseHost ? listCodevalancheComputerUseMcpTools().map(tool => tool.name) : [])],
    ["browser", new Set(input.browserHost ? listCodevalancheBrowserMcpTools(input.browserHost.screenshotSupported === true).map(tool => tool.name) : [])],
    ["preview", new Set(previewTools.map(tool => tool.name))],
    ["wake", new Set(input.wakeHost ? listCodevalancheWakeMcpTools(input.wakeHost.monitorsOffered === true).map(tool => tool.name) : [])],
  ])
  const lifecycle = new AbortController()
  const computerCalls = new Map<string, AbortController>()
  const cancelledComputerCalls = new Set<string>()
  const abortLifecycle = () => lifecycle.abort(input.signal?.reason || "run_cancelled")
  input.signal?.addEventListener("abort", abortLifecycle, { once: true })
  if (input.signal?.aborted) abortLifecycle()
  const token = randomUUID()
  const host = await acquireCodevalancheClaudePermissionHost()
  // Only the per-run config is written here. The script and the listener came
  // from the shared host, which is the whole saving.
  const runDir = await makePrivateBridgeDirectory("codevalanche-claude-permission-run-")
  const configPath = path.join(runDir, "mcp.json")
  const scriptPath = host.scriptPath
  const url = host.url
  // W6 item 7: the guide exists only when one of the tools this run offers
  // actually has a shorter line; with nothing to shorten the env, the list and
  // --allowedTools stay exactly as before.
  const progressive = input.progressiveToolDisclosure === true && Object.keys(buildCodevalancheToolSummaries([
    ...(input.computerUseHost ? listCodevalancheComputerUseMcpTools() : []),
    ...(input.browserHost ? listCodevalancheBrowserMcpTools(input.browserHost.screenshotSupported === true) : []),
    ...peerTools,
    ...previewTools,
    ...(input.wakeHost ? listCodevalancheWakeMcpTools(input.wakeHost.monitorsOffered === true) : []),
  ])).length > 0
  const peerOfferPath = path.join(runDir, "peer-tools.json")
  const customPeerOffer = input.peerHost && (input.peerHost.projects !== undefined || input.peerHost.legacyEnabled === false)
  const peerOfferBytes = JSON.stringify({ tools: peerTools, summaries: buildCodevalancheToolSummaries(peerTools) })
  if (customPeerOffer) await writeScratchFile(peerOfferPath, peerOfferBytes, { encoding: "utf8", mode: 0o600 })
  const serverEnv = {
    CODEVALANCHE_SUPABASE_ENABLED: supabaseToolsAvailable() && readCodevalancheSupabaseToolRunner() ? "1" : "0",
    CODEVALANCHE_PERMISSION_URL: url,
    CODEVALANCHE_PERMISSION_TOKEN: token,
    CODEVALANCHE_COMPUTER_USE_ENABLED: input.computerUseHost ? "1" : "0",
    CODEVALANCHE_BROWSER_TOOLS_ENABLED: input.browserHost ? "1" : "0",
    CODEVALANCHE_PEER_TOOLS_ENABLED: input.peerHost ? "1" : "0",
    CODEVALANCHE_VERCEL_PUBLISH_ENABLED: input.previewHost?.vercel === true ? "1" : "0",
    CODEVALANCHE_PREVIEW_TOOLS_ENABLED: input.previewHost ? "1" : "0",
    ...(input.omitIosPreview === true ? { CODEVALANCHE_OMIT_IOS_PREVIEW: "1" } : {}),
    CODEVALANCHE_ANDROID_TOOL_ENABLED: input.previewHost?.androidOffered === true ? "1" : "0",
    CODEVALANCHE_WAKE_TOOLS_ENABLED: input.wakeHost ? "1" : "0",
    CODEVALANCHE_MONITOR_TOOLS_ENABLED: input.wakeHost?.monitorsOffered ? "1" : "0",
    CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED: input.browserHost?.screenshotSupported === true ? "1" : "0",
    ...(customPeerOffer ? { CODEVALANCHE_PEER_TOOL_OFFER_PATH: peerOfferPath } : {}),
    ...(progressive ? { [CODEVALANCHE_PROGRESSIVE_TOOLS_ENV]: "1" } : {}),
  }
  const runEntry: ClaudePermissionHandler = { handle: (body, origin) => handlePermission(body, origin) }
  let leased = false
  let released = false, routingRevision = 0
  const checkOriginalTool = (body: string) => {
    const value: unknown = JSON.parse(body)
    if (isRecord(value) && typeof value.kind === "string" && originalTools.has(value.kind)
      && (typeof value.tool !== "string" || !originalTools.get(value.kind)!.has(value.tool))) throw new Error(value.kind === "peer" ? "peer_tool_unavailable" : "claude_permission_bridge_tool_unknown")
    if (isRecord(value) && value.kind === "peer") {
      const original = peerTools.find(tool => tool.name === value.tool)!
      const properties = original.inputSchema.properties as Record<string, unknown>
      const required = (original.inputSchema.required ?? []) as string[], args = isRecord(value.arguments) ? value.arguments : {}
      if (Object.keys(args).some(key => !Object.hasOwn(properties, key)) || required.some(key => !Object.hasOwn(args, key))) throw new Error("peer_tool_arguments_invalid")
    }
  }
  const routedEntry = (entry: ClaudePermissionHandler): ClaudePermissionHandler => {
    const revision = ++routingRevision
    return { handle: async body => {
      checkOriginalTool(body)
      if (released || revision !== routingRevision) return Promise.reject(new Error("claude_permission_bridge_run_ended"))
      return entry.handle(body, { plan, current: () => !released && revision === routingRevision })
    } }
  }
  const configBytes = JSON.stringify({
    ...input.baseSettings,
    mcpServers: {
      ...(isRecord(input.baseSettings?.mcpServers) ? input.baseSettings.mcpServers : {}),
      [input.mcpServerName ?? "codevalanche_permission"]: {
        command: process.execPath,
        args: [scriptPath],
        env: serverEnv,
      },
    },
  })
  await writeScratchFile(configPath, configBytes, { encoding: "utf8", mode: 0o600 })

  async function handlePermission(body: string, origin?: { plan: object; current(): boolean }): Promise<Record<string, unknown>> {
    const parsedValue: unknown = JSON.parse(body)
    const parsed = isRecord(parsedValue) ? parsedValue : {}
    if (parsed.kind === "computer_use_cancel" && typeof parsed.callNonce === "string") {
      const controller = computerCalls.get(parsed.callNonce)
      if (controller) controller.abort("mcp_request_cancelled")
      else cancelledComputerCalls.add(parsed.callNonce)
      return { ok: true }
    }
    if (parsed.kind === "supabase" && isSupabaseTool(parsed.tool)) {
      const runSupabaseTool = readCodevalancheSupabaseToolRunner()
      if (!runSupabaseTool) throw new Error("supabase_tool_unavailable")
      return runSupabaseTool({runId:input.runId,harnessId:"claude-code",signal:lifecycle.signal,emit:input.emit},input.workspaceRoot,parsed.tool,isRecord(parsed.arguments)?parsed.arguments:{})
    }
    if (parsed.kind === "peer") {
      if (!input.peerHost || !isCodevalanchePeerToolName(parsed.tool, input.peerHost) || typeof parsed.callId !== "string") throw new Error("peer_tool_unavailable")
      return projectCodevalanchePeerMcpResult(await executeCodevalanchePeerTool({
        host: input.peerHost, runId: input.runId, workspaceRoot: input.workspaceRoot, callId: parsed.callId,
        tool: parsed.tool, arguments: isRecord(parsed.arguments) ? parsed.arguments : {}, signal: lifecycle.signal,
        privateContext: origin ? observeCodevalancheProjectsInstalledInvocation(origin.plan,
          { runId: input.runId, workspaceRoot: input.workspaceRoot, callId: parsed.callId, tool: parsed.tool },
          () => origin.current() && !lifecycle.signal.aborted) : undefined,
      }), parsed.tool)
    }
    if (parsed.kind === "wake") {
      if (!input.wakeHost || !isCodevalancheWakeToolName(parsed.tool)) throw new Error("wake_tool_unavailable")
      return projectCodevalancheWakeMcpResult(await executeCodevalancheWakeTool({
        host: input.wakeHost, runId: input.runId, workspaceRoot: input.workspaceRoot,
        tool: parsed.tool, arguments: isRecord(parsed.arguments) ? parsed.arguments : {}, signal: lifecycle.signal,
      }))
    }
    if (parsed.kind === "preview") {
      if (!input.previewHost || !isCodevalanchePreviewToolName(parsed.tool)) throw new Error("preview_tool_unavailable")
      return await spillCodevalancheToolOutput(projectCodevalanchePreviewMcpResult(await executeCodevalanchePreviewTool({
        host: input.previewHost, runId: input.runId, workspaceRoot: input.workspaceRoot,
        tool: parsed.tool, arguments: isRecord(parsed.arguments) ? parsed.arguments : {}, signal: lifecycle.signal,
        // SEC-01: the preview tools are never in `preAllowedToolNames`, so a
        // call reaches this listener only after Claude Code's own permission
        // engine admitted it, under the same permission mode and prompt that
        // govern its Bash. That admission is this run's approval of `preview_start`.
        startAuthorization: { kind: "harness_permission", harnessId: "claude-code" },
      })), { family: "preview", tool: parsed.tool, runId: input.runId })
    }
    if (parsed.kind === "browser") {
      if (!input.browserHost || !isCodevalancheBrowserToolName(parsed.tool)) throw new Error("embedded_browser_tool_unavailable")
      return await spillCodevalancheToolOutput(projectCodevalancheBrowserMcpResult(await executeCodevalancheBrowserTool({
        host: input.browserHost, runId: input.runId, workspaceRoot: input.workspaceRoot,
        tool: parsed.tool, arguments: isRecord(parsed.arguments) ? parsed.arguments : {}, signal: lifecycle.signal,
      })), { family: "browser", tool: parsed.tool, runId: input.runId })
    }
    if (parsed.kind === "computer_use") {
      const toolName = parsed.tool
      if (!input.computerUseHost || !isCodevalancheComputerUseToolName(toolName)) {
        throw new Error("claude_computer_use_tool_unavailable")
      }
      const callNonce = typeof parsed.callNonce === "string" ? parsed.callNonce : String(parsed.callId ?? randomUUID())
      if (computerCalls.has(callNonce)) throw new Error("computer_use_request_id_duplicate")
      const controller = new AbortController()
      if (cancelledComputerCalls.delete(callNonce)) controller.abort("mcp_request_cancelled")
      computerCalls.set(callNonce, controller)
      try {
      const response = await executeCodevalancheComputerUseTool({
        host: input.computerUseHost,
        signal: AbortSignal.any([lifecycle.signal, controller.signal]),
        runId: input.runId,
        turnId: typeof parsed.turn_id === "string" && parsed.turn_id.trim()
          ? parsed.turn_id
          : `claude:${input.runId}`,
        tool: toolName,
        arguments: isRecord(parsed.arguments) ? parsed.arguments : {},
      })
      return await spillCodevalancheToolOutput({ ...projectCodevalancheComputerUseMcpResult(response) }, { family: "computer_use", tool: toolName, runId: input.runId })
      } finally { computerCalls.delete(callNonce) }
    }
    throw new Error("claude_permission_bridge_tool_unknown")
  }

  const plan: CodevalancheDesktopClaudePermissionBridgePlan = {
    mcpConfigPath: configPath,
    mcpServer: { command: process.execPath, args: [scriptPath], env: serverEnv },
    ...(progressive || originalProjects?.tools.length
      ? { preAllowedToolNames: [
        ...(progressive ? [codevalancheToolGuideClaudeAllowedToolName(input.mcpServerName ?? "codevalanche_permission")] : []),
        ...(originalProjects?.tools.map(tool => `mcp__${input.mcpServerName ?? "codevalanche_permission"}__${tool.name}`) ?? []),
      ] }
      : {}),
    lease: () => {
      leased = true
      let held: { body: string; resolve: (answer: Record<string, unknown>) => void; reject: (error: unknown) => void }[] = []
      const settleHeld = (entry: ClaudePermissionHandler) => {
        const waiting = held
        held = []
        for (const request of waiting) entry.handle(request.body).then(request.resolve, request.reject)
      }
      const holdEntry: ClaudePermissionHandler = {
        handle: (body) => new Promise((resolve, reject) => { held.push({ body, resolve, reject }) }),
      }
      return {
        // Only a plan from this module has a handler to lend; anything else is refused.
        route: (next: unknown) => {
          const entry = (typeof next === "object" && next !== null && PLAN_ENTRIES.get(next)) || PARKED_RUN_ENTRY
          const routed = routedEntry(entry)
          host.runs.set(token, routed)
          settleHeld(routed)
        },
        hold: () => {
          routingRevision++
          host.runs.set(token, { handle: async body => { checkOriginalTool(body); return holdEntry.handle(body) } })
        },
        release: async () => {
          released = true; routingRevision++
          closeCodevalancheProjectsInstalledOffer(plan)
          host.runs.delete(token)
          settleHeld(PARKED_RUN_ENTRY)
          await releaseCodevalancheClaudePermissionHostIfIdle()
        },
      }
    },
    cleanup: async () => {
      // Unregister FIRST. From this instant a late request bearing this token
      // is a 403 rather than something the shared listener could resolve to a
      // sibling run — the failure a shared server would otherwise introduce.
      // A leased token belongs to the parked child now, and is refused there.
      if (!leased) host.runs.delete(token)
      if (!leased) { released = true; routingRevision++; closeCodevalancheProjectsInstalledOffer(plan) }
      releaseCodevalancheProjectsInstalledOfferFiles(plan)
      lifecycle.abort("permission_bridge_cleanup")
      computerCalls.clear()
      cancelledComputerCalls.clear()
      input.signal?.removeEventListener("abort", abortLifecycle)
      await rm(runDir, { recursive: true, force: true })
      // The listener outlives this run only while another run still holds it.
      // A tool call can hold a keep-alive socket while a run is being
      // cancelled, so the idle release closes owned sockets explicitly after
      // rejecting the pending call rather than hanging.
      await releaseCodevalancheClaudePermissionHostIfIdle()
    },
  }
  PLAN_ENTRIES.set(plan, runEntry)
  if (originalProjects) prepareCodevalancheProjectsInstalledOffer({ plan, runId: input.runId, workspaceRoot: input.workspaceRoot,
    tools: originalProjects.tools, instructions: originalProjects.instructions, mcpServer: plan.mcpServer,
    files: [{ path: configPath, bytes: configBytes, retained: false }, { path: peerOfferPath, bytes: peerOfferBytes, retained: false },
      { path: scriptPath, bytes: CLAUDE_PERMISSION_MCP_SERVER_SOURCE, retained: true }] })
  host.runs.set(token, routedEntry(runEntry))
  return plan
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const CLAUDE_PERMISSION_MCP_SERVER_SOURCE = String.raw`
import http from "node:http"
import readline from "node:readline"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

// A plain http.request has no timeout of its own. fetch() would end a
// permission that waits more than five minutes (undici's headersTimeout) with
// "fetch failed", and the model would read that as the tool having failed.
function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (response) => {
      let data = ""
      response.setEncoding("utf8")
      response.on("data", (chunk) => { data += chunk })
      response.on("end", () => { try { resolve(JSON.parse(data)) } catch (error) { reject(error) } })
    })
    request.on("error", reject)
    request.end(body)
  })
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })
const computerTools = process.env.CODEVALANCHE_COMPUTER_USE_ENABLED === "1"
  ? ${JSON.stringify(listCodevalancheComputerUseMcpTools())}
  : []
const browserTools = process.env.CODEVALANCHE_BROWSER_TOOLS_ENABLED === "1"
  ? ${JSON.stringify(listCodevalancheBrowserMcpTools(true))}.filter(tool => process.env.CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED === "1" || tool.name !== "browser_screenshot")
  : []
const peerOffer = process.env.CODEVALANCHE_PEER_TOOL_OFFER_PATH
  ? JSON.parse(readFileSync(process.env.CODEVALANCHE_PEER_TOOL_OFFER_PATH, "utf8")) : null
const peerTools = process.env.CODEVALANCHE_PEER_TOOLS_ENABLED === "1"
  ? (peerOffer ? peerOffer.tools : ${JSON.stringify(listCodevalanchePeerMcpTools())}) : []
const previewTools = process.env.CODEVALANCHE_PREVIEW_TOOLS_ENABLED === "1"
  ? ${JSON.stringify(listCodevalanchePreviewMcpTools(true, true))}
    .filter(tool => process.env.CODEVALANCHE_OMIT_IOS_PREVIEW !== "1" || tool.name !== "ios_preview")
    .filter(tool => process.env.CODEVALANCHE_ANDROID_TOOL_ENABLED === "1" || tool.name !== "android_device")
    .filter(tool => tool.name !== "vercel_publish" || process.env.CODEVALANCHE_VERCEL_PUBLISH_ENABLED === "1")
  : []
const wakeTools = process.env.CODEVALANCHE_WAKE_TOOLS_ENABLED === "1"
  ? ${JSON.stringify(listCodevalancheWakeMcpTools(true))}.filter(tool => process.env.CODEVALANCHE_MONITOR_TOOLS_ENABLED === "1" || tool.name !== "monitor_start")
  : []
// W6 item 7: with the flag, each tool is listed with its one-line summary and
// the guide answers the full description here, without a round trip.
const supabaseTools = process.env.CODEVALANCHE_SUPABASE_ENABLED === "1" ? ${JSON.stringify(SUPABASE_TOOLS)} : []
const offeredTools = [...computerTools, ...browserTools, ...peerTools, ...previewTools, ...wakeTools, ...supabaseTools]
const toolSummaries = { ...${JSON.stringify(buildCodevalancheToolSummaries([
  ...listCodevalancheComputerUseMcpTools(), ...listCodevalancheBrowserMcpTools(true),
  ...listCodevalanchePeerMcpTools(), ...listCodevalanchePreviewMcpTools(true), ...listCodevalancheWakeMcpTools(true),
]))}, ...(peerOffer?.summaries || {}) }
const guideName = ${JSON.stringify(CODEVALANCHE_TOOL_GUIDE_NAME)}
const shortenedNames = process.env.${CODEVALANCHE_PROGRESSIVE_TOOLS_ENV} === "1"
  ? offeredTools.filter((tool) => Object.hasOwn(toolSummaries, tool.name)).map((tool) => tool.name)
  : []
const guideTemplate = ${JSON.stringify(buildCodevalancheToolGuideMcpTool([]))}
const listedTools = shortenedNames.length === 0 ? offeredTools : [
  ...offeredTools.map((tool) => shortenedNames.includes(tool.name) ? { ...tool, description: toolSummaries[tool.name] } : tool),
  { ...guideTemplate, inputSchema: { ...guideTemplate.inputSchema, properties: { name: { ...guideTemplate.inputSchema.properties.name, enum: shortenedNames } } } },
]
function send(value) { process.stdout.write(JSON.stringify(value) + "\n") }
const activeComputerCalls = new Map()
rl.on("line", async (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === "notifications/initialized") return
  if (message.method === "notifications/cancelled") {
    const callNonce = activeComputerCalls.get(String(message.params?.requestId))
    if (callNonce) void post(process.env.CODEVALANCHE_PERMISSION_URL, process.env.CODEVALANCHE_PERMISSION_TOKEN,
      JSON.stringify({ kind: "computer_use_cancel", callNonce })).catch(() => {})
    return
  }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "codevalanche-permission", version: "1.0.0" } } })
    return
  }
  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: listedTools } })
    return
  }
  if (message.method === "tools/call" && shortenedNames.length > 0 && message.params?.name === guideName) {
    const wanted = typeof message.params?.arguments?.name === "string" ? message.params.arguments.name.trim() : ""
    const tool = offeredTools.find((entry) => entry.name === wanted)
    send({ jsonrpc: "2.0", id: message.id, result: tool
      ? { content: [{ type: "text", text: tool.name + "\n\n" + tool.description }] }
      : { isError: true, content: [{ type: "text", text: "Unknown Codevalanche tool. Known tools: " + offeredTools.map((entry) => entry.name).join(", ") + "." }] } })
    return
  }
  if (message.method === "tools/call") {
    const isComputerUse = computerTools.some((tool) => tool.name === message.params?.name)
    const isBrowser = browserTools.some((tool) => tool.name === message.params?.name)
    const isPeer = peerTools.some((tool) => tool.name === message.params?.name)
    const isPreview = previewTools.some((tool) => tool.name === message.params?.name)
    const isSupabase = supabaseTools.some((tool) => tool.name === message.params?.name)
    const isWake = wakeTools.some((tool) => tool.name === message.params?.name)
    if (!isComputerUse && !isBrowser && !isPeer && !isPreview && !isWake && !isSupabase) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown Codevalanche MCP tool" } })
      return
    }
    const callNonce = randomUUID()
    if (isComputerUse) activeComputerCalls.set(String(message.id), callNonce)
    try {
      const requestBody = { kind: isSupabase ? "supabase" : isWake ? "wake" : isPreview ? "preview" : isPeer ? "peer" : isBrowser ? "browser" : "computer_use", callId: String(message.id), callNonce, tool: message.params.name, arguments: message.params.arguments || {} }
      let result = await post(process.env.CODEVALANCHE_PERMISSION_URL, process.env.CODEVALANCHE_PERMISSION_TOKEN, JSON.stringify(requestBody))
      if (!Array.isArray(result?.content)) {
        result = { isError: true, content: [{ type: "text", text: JSON.stringify(result) }] }
      }
      send({ jsonrpc: "2.0", id: message.id, result })
    } catch (error) {
      send({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: String(error?.message || error) }] } })
    } finally {
      if (activeComputerCalls.get(String(message.id)) === callNonce) activeComputerCalls.delete(String(message.id))
    }
    return
  }
  if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })
})
`
