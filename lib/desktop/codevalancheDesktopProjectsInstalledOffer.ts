import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import type { CodevalanchePeerMcpToolDefinition } from "./codevalancheDesktopPeerTools.ts"
import { canonicalCodevalancheProjectsControlJson as canonical } from "../projects/codevalancheProjectsControlValidation.ts"

const OFFER = Symbol("projects-installed-offer"), INVOCATION = Symbol("projects-installed-invocation")
type CodevalancheProjectsInstalledOffer = Readonly<{ [OFFER]: true }>
type CodevalancheProjectsInstalledInvocation = Readonly<{ [INVOCATION]: true }>
export type CodevalancheProjectsToolTransportContext = Readonly<{
  installedOffer: CodevalancheProjectsInstalledOffer; invocation: CodevalancheProjectsInstalledInvocation
}>
export type CodevalancheProjectsOriginalOffer = Readonly<{
  tools: readonly CodevalanchePeerMcpToolDefinition[]; instructions: string; offerRevision: string
}>
/** Distinct actual transport holders; these selected fields alone never qualify one. */
type CodevalancheProjectsInstalledHolder =
  | Readonly<{ kind: "claude_child"; originalRunId: string; anchorRef: string; namespaceRef: string; processIncarnationRef: string
    handoffSessionFingerprint: string; projectsSessionKeyRef: string }>
  | Readonly<{ kind: "codex_thread"; originalRunId: string; nativeThreadRef: string; installationRef: string; projectsSessionKeyRef: string }>
  | Readonly<{ kind: "native_mcp"; family: "gemini" | "zcode"; originalRunId: string; installationRef: string; projectsSessionKeyRef: string }>
type CodevalancheProjectsInstalledTransport = "claude_mcp" | "gemini_mcp" | "zcode_mcp" | "codex_dynamic"
type Call = Readonly<{ runId: string; workspaceRoot: string; callId: string; tool: string }>
type McpServer = Readonly<{ command: string; args: readonly string[]; env: Readonly<Record<string, string>> }>
type Prepared = {
  selection: CodevalancheProjectsOriginalOffer; runId: string; workspaceRoot: string
  transport: CodevalancheProjectsInstalledTransport; active: boolean; filesReleased: boolean
  files?: readonly Readonly<{ path: string; bytes: string; retained: boolean }>[]
  mcpServer?: McpServer
  codex?: { session: object; threadId?: string; dynamicTools: readonly unknown[]; developerInstructions: string; current(): boolean }
  nativeMcp?: { owner?: object; sessionId?: string; wire: unknown }
  holder?: { owner: object; value: CodevalancheProjectsInstalledHolder; current(): boolean }
}
const plans = new WeakMap<object, Prepared>(), children = new WeakMap<object, Prepared>()
const offers = new WeakMap<object, Prepared>()
const invocations = new WeakMap<object, { prepared: Prepared; offer: object; call: Call; current(): boolean }>()
const contexts = new WeakSet<object>()
const object = (value: unknown): value is object => !!value && typeof value === "object"
function freeze<T>(value: T): T {
  if (object(value)) { for (const item of Object.values(value)) freeze(item); Object.freeze(value) }
  return value
}
function strictTrue(read: () => unknown): boolean {
  try { const value = read(); if (value === true) return true; void Promise.resolve(value).catch(() => {}) } catch { /* Refusal only. */ }
  return false
}
function configurationCurrent(prepared: Prepared): boolean {
  if (!prepared.active) return false
  if (prepared.transport === "codex_dynamic") {
    if (prepared.codex && strictTrue(prepared.codex.current)) return true
    prepared.active = false; return false
  }
  try {
    if (prepared.files?.length && prepared.files.every(file => prepared.filesReleased && !file.retained || readFileSync(file.path, "utf8") === file.bytes)) return true
  } catch { /* An observed missing/changed configuration cannot be restored into authority. */ }
  prepared.active = false
  return false
}
function holderCurrent(prepared: Prepared): boolean {
  if (!prepared.holder) return false // Preparation and pre-ACK are not a retired installation.
  const sameOwner = prepared.holder.value.kind === "claude_child" ? children.get(prepared.holder.owner) === prepared
    : prepared.holder.value.kind === "codex_thread" ? prepared.codex?.session === prepared.holder.owner && !!prepared.codex.threadId
    : prepared.nativeMcp?.owner === prepared.holder.owner && !!prepared.nativeMcp.sessionId
  if (sameOwner && configurationCurrent(prepared) && strictTrue(prepared.holder.current)) return true
  prepared.active = false
  return false
}
/** Called only by the actual bridge issuer after writing its exact private files. No token leaves this map. */
export function prepareCodevalancheProjectsInstalledOffer(input: {
  plan: object; runId: string; workspaceRoot: string; tools: readonly CodevalanchePeerMcpToolDefinition[]; instructions?: string
  files: readonly Readonly<{ path: string; bytes: string; retained: boolean }>[]
  mcpServer?: McpServer
}): void {
  if (plans.has(input.plan) || !input.runId || !input.workspaceRoot || !input.files.length) throw new Error("projects_installed_offer_preparation_invalid")
  const tools = structuredClone(input.tools), instructions = input.instructions ?? ""
  const selection = freeze({ tools, instructions, offerRevision: createHash("sha256").update(canonical({ tools, instructions })).digest("hex") })
  const prepared: Prepared = { selection, runId: input.runId, workspaceRoot: input.workspaceRoot, transport: "claude_mcp", active: true,
    filesReleased: false, files: freeze(structuredClone(input.files)), ...(input.mcpServer ? { mcpServer: freeze(structuredClone(input.mcpServer)) } : {}) }
  if (!configurationCurrent(prepared)) throw new Error("projects_installed_offer_configuration_invalid")
  plans.set(input.plan, prepared)
}
type CodevalancheProjectsNativeMcpWire =
  | Readonly<{ kind: "gemini_defaults"; defaultsPath: string; command: string; args: readonly string[]; cwd: string }>
  | Readonly<{ kind: "zcode_create"; mcpServers: readonly unknown[] }>

/** The exact original MCP tuple, followed by the actual owner's accepted native session. */
export function captureCodevalancheProjectsNativeMcpInstalledOffer(input: {
  plan: object; family: "gemini" | "zcode"; runId: string; workspaceRoot: string; wire: CodevalancheProjectsNativeMcpWire; current(): boolean
}): Readonly<{ attachActualOwner(owner: object): void; bindAcceptedSession(sessionId: string): void; close(): void }> {
  const prepared = plans.get(input.plan)
  const plan = input.plan as { mcpConfigPath?: unknown; mcpServer?: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> } }
  if (!prepared || prepared.holder || prepared.codex || prepared.nativeMcp || prepared.runId !== input.runId
    || prepared.workspaceRoot !== input.workspaceRoot || !configurationCurrent(prepared) || !plan.mcpServer) throw new Error("projects_installed_offer_preparation_invalid")
  const server = prepared.mcpServer, wire = structuredClone(input.wire)
  if (!server || canonical(plan.mcpServer) !== canonical(server)) throw new Error("projects_installed_offer_wire_invalid")
  if (input.family === "gemini" && wire.kind === "gemini_defaults") {
    if (wire.defaultsPath !== plan.mcpConfigPath || wire.cwd !== input.workspaceRoot || !wire.command?.trim()
      || !Array.isArray(wire.args) || wire.args.some(arg => typeof arg !== "string")
      || !prepared.files?.some(file => file.path === wire.defaultsPath && !file.retained)) throw new Error("projects_installed_offer_wire_invalid")
    const config = JSON.parse(readFileSync(wire.defaultsPath, "utf8")) as { mcpServers?: Record<string, unknown> }
    if (!config.mcpServers || Object.values(config.mcpServers).filter(value => canonical(value) === canonical(server)).length !== 1) throw new Error("projects_installed_offer_wire_invalid")
  } else if (input.family === "zcode" && wire.kind === "zcode_create") {
    const expected = { name: "codevalanche_peer", command: server.command, args: [...server.args],
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })), isolation: "session" }
    if (canonical(wire.mcpServers) !== canonical([expected])) throw new Error("projects_installed_offer_wire_invalid")
  } else throw new Error("projects_installed_offer_wire_invalid")
  const nativeMcp: NonNullable<Prepared["nativeMcp"]> = { wire: freeze(wire) }
  prepared.nativeMcp = nativeMcp; prepared.transport = input.family === "gemini" ? "gemini_mcp" : "zcode_mcp"
  const installationRef = `projects-native-mcp-installation:${createHash("sha256").update(canonical({ family: input.family,
    runId: input.runId, workspaceRoot: input.workspaceRoot, offerRevision: prepared.selection.offerRevision, nonce: randomUUID() })).digest("hex")}`
  const refuse = (): never => { prepared.active = false; throw new Error("projects_installed_offer_native_session_invalid") }
  return Object.freeze({
    attachActualOwner(owner: object) {
      if (!object(owner) || nativeMcp.owner || !configurationCurrent(prepared) || !strictTrue(input.current)) return refuse()
      nativeMcp.owner = owner
    },
    bindAcceptedSession(sessionId: string) {
      if (!nativeMcp.owner || typeof sessionId !== "string" || !sessionId.trim() || sessionId !== sessionId.trim() || sessionId.includes("\0")
        || sessionId.length > 1024 || !configurationCurrent(prepared) || !strictTrue(input.current)
        || nativeMcp.sessionId !== undefined && nativeMcp.sessionId !== sessionId) return refuse()
      if (nativeMcp.sessionId === sessionId) return
      nativeMcp.sessionId = sessionId
      prepared.holder = { owner: nativeMcp.owner, current: input.current, value: freeze({ kind: "native_mcp" as const, family: input.family,
        originalRunId: input.runId, installationRef, projectsSessionKeyRef: `projects-native-session:${createHash("sha256").update(canonical(sessionId)).digest("hex")}` }) }
    },
    close() { prepared.active = false },
  })
}
/** Actual validated bridge request only; pending/prepared or copied holders issue no invocation proof. */
export function observeCodevalancheProjectsInstalledInvocation(plan: unknown, call: Call, current: () => boolean): CodevalancheProjectsToolTransportContext | undefined {
  const prepared = object(plan) ? plans.get(plan) : undefined
  return prepared ? observeInvocation(prepared, call, current) : undefined
}
function observeInvocation(prepared: Prepared, call: Call, current: () => boolean): CodevalancheProjectsToolTransportContext | undefined {
  if (!prepared || !holderCurrent(prepared) || prepared.workspaceRoot !== call.workspaceRoot || !call.runId || !call.callId
    || !prepared.selection.tools.some(tool => tool.name === call.tool) || !strictTrue(current)) return undefined
  const offer = Object.freeze(Object.defineProperty(Object.create(null), OFFER, { value: true })) as CodevalancheProjectsInstalledOffer
  const invocation = Object.freeze(Object.defineProperty(Object.create(null), INVOCATION, { value: true })) as CodevalancheProjectsInstalledInvocation
  offers.set(offer, prepared); invocations.set(invocation, { prepared, offer, call: freeze({ ...call }), current })
  const context = Object.freeze({ installedOffer: offer, invocation }); contexts.add(context)
  return context
}
/** Private actual outgoing start tuple. The caller binds only the same-session validated native ACK. */
export function captureCodevalancheProjectsCodexInstalledOffer(input: {
  session: object; runId: string; workspaceRoot: string; tools: readonly CodevalanchePeerMcpToolDefinition[]; instructions?: string
  dynamicTools: readonly unknown[]; developerInstructions: string; current(): boolean
}): Readonly<{
  bindAcceptedThread(threadId: string): void
  observe(call: Call & Readonly<{ session: object; threadId: string }>): CodevalancheProjectsToolTransportContext | undefined
  close(): void
}> {
  if (!object(input.session) || !input.runId || !input.workspaceRoot || typeof input.developerInstructions !== "string") throw new Error("projects_installed_offer_preparation_invalid")
  const tools = structuredClone(input.tools), instructions = input.instructions ?? "", dynamicTools = freeze(structuredClone(input.dynamicTools))
  if (instructions.trim() && !input.developerInstructions.includes(instructions.trim())) throw new Error("projects_installed_offer_wire_invalid")
  // Progressive disclosure may change descriptions; the actual wire schema must still install each original tool exactly once.
  for (const tool of tools) {
    const matches = dynamicTools.filter(value => object(value) && (value as { name?: unknown }).name === tool.name) as { inputSchema?: unknown }[]
    if (matches.length !== 1 || canonical(matches[0].inputSchema) !== canonical(tool.inputSchema)) throw new Error("projects_installed_offer_wire_invalid")
  }
  const selection = freeze({ tools, instructions, offerRevision: createHash("sha256").update(canonical({ tools, instructions })).digest("hex") })
  const codex: NonNullable<Prepared["codex"]> = { session: input.session, dynamicTools, developerInstructions: input.developerInstructions, current: input.current }
  const prepared: Prepared = { selection, runId: input.runId, workspaceRoot: input.workspaceRoot, transport: "codex_dynamic", active: true, filesReleased: false, codex }
  const installationRef = `projects-codex-installation:${createHash("sha256").update(canonical({ runId: input.runId, workspaceRoot: input.workspaceRoot,
    offerRevision: selection.offerRevision, dynamicTools, developerInstructions: codex.developerInstructions, nonce: randomUUID() })).digest("hex")}`
  return Object.freeze({
    bindAcceptedThread(threadId: string) {
      if (!threadId?.trim() || !configurationCurrent(prepared)) throw new Error("projects_installed_offer_thread_invalid")
      if (codex.threadId !== undefined) throw new Error("projects_installed_offer_thread_conflict")
      codex.threadId = threadId
      prepared.holder = { owner: input.session, current: input.current, value: freeze({ kind: "codex_thread" as const, originalRunId: input.runId,
        nativeThreadRef: `projects-codex-thread:${createHash("sha256").update(threadId).digest("hex")}`,
        projectsSessionKeyRef: `projects-native-session:${createHash("sha256").update(canonical(threadId)).digest("hex")}`, installationRef }) }
    },
    observe(call: Call & Readonly<{ session: object; threadId: string }>) {
      if (call.session !== codex.session || call.threadId !== codex.threadId || call.runId !== prepared.runId) return undefined
      return observeInvocation(prepared, { runId: call.runId, workspaceRoot: call.workspaceRoot, callId: call.callId, tool: call.tool }, input.current)
    },
    close() { prepared.active = false },
  })
}
export function readCodevalancheProjectsInstalledInvocation(context: unknown, call: Call):
  (CodevalancheProjectsOriginalOffer & Readonly<{ transport: CodevalancheProjectsInstalledTransport; holder: CodevalancheProjectsInstalledHolder }>) | null {
  if (!object(context) || !contexts.has(context)) return null
  const candidate = context as Partial<CodevalancheProjectsToolTransportContext>
  const invocation = object(candidate.invocation) ? invocations.get(candidate.invocation) : undefined
  if (!invocation || candidate.installedOffer !== invocation.offer || offers.get(invocation.offer) !== invocation.prepared
    || canonical(invocation.call) !== canonical(call) || !holderCurrent(invocation.prepared) || !strictTrue(invocation.current)) return null
  return Object.freeze({ ...invocation.prepared.selection, transport: invocation.prepared.transport, holder: invocation.prepared.holder!.value })
}
/** Only the bridge's own cleanup may retire its files while the leased native installation remains. */
export function releaseCodevalancheProjectsInstalledOfferFiles(plan: object): void { const prepared = plans.get(plan); if (prepared) prepared.filesReleased = true }
export function closeCodevalancheProjectsInstalledOffer(plan: object): void { const prepared = plans.get(plan); if (prepared) prepared.active = false }
