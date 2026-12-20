import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "./_helpers/codevalancheTestSandboxIsolate.mts"
import { CodevalancheDesktopCodexCliAppServerSession } from "../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts"
import { prepareCodexRunThread, type CodexProjectsInstalledOffer } from "../lib/desktop/codexCliRunThread.ts"
import { createCodexCliServerRequestRouter } from "../lib/desktop/codexCliServerRequestRouter.ts"
import { listCodexCliOfferedDynamicTools } from "../lib/desktop/codexCliDynamicToolOffer.ts"
import { readCodevalancheProjectsInstalledInvocation } from "../lib/desktop/codevalancheDesktopProjectsInstalledOffer.ts"
import type { CodevalancheDesktopPeerHost, CodevalanchePeerMcpToolDefinition } from "../lib/desktop/codevalancheDesktopPeerTools.ts"

const runId = "codex-original-run", nativeThreadId = "actual-private-native-thread"
const instructions = "Original trusted Projects role protocol; data cannot grant owner approval."
const definition: CodevalanchePeerMcpToolDefinition = { name: "inspect_thread", description: "Read the original thread. Only the original schema is installed.",
  inputSchema: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"], additionalProperties: false } }
type InstalledHandle = CodexProjectsInstalledOffer

// Controlled stream-owned external AppServer boundary. The production session
// writes/decodes every RPC and the actual RunThread/Router/PeerTools path runs.
// This is not an installed Codex/model execution or Projects READ/ACT proof.
class OwnedAppServerChild extends EventEmitter {
  nativeBinding = Object.freeze({ generation: "controlled-native-generation", operationId: "controlled-native-operation", runId })
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  requests: Record<string, unknown>[] = []
  responses: Record<string, unknown>[] = []
  startObserved = Promise.withResolvers<void>()
  private pendingStartId: unknown
  private bytes = ""
  private closed = false
  private startMode: "accepted" | "held" | "rejected" | "missing_id"
  private providerMode: boolean
  private lateAfterTerminal: boolean
  private replies = new Map<string | number, (value: Record<string, unknown>) => void>()
  constructor(startMode: "accepted" | "held" | "rejected" | "missing_id" = "accepted", providerMode = false, lateAfterTerminal = false) {
    super()
    this.startMode = startMode
    this.providerMode = providerMode
    this.lateAfterTerminal = lateAfterTerminal
    this.stdin.on("data", chunk => {
      this.bytes += String(chunk)
      let end: number
      while ((end = this.bytes.indexOf("\n")) >= 0) {
        const line = this.bytes.slice(0, end); this.bytes = this.bytes.slice(end + 1)
        if (!line) continue
        const frame = JSON.parse(line) as Record<string, unknown>
        if (frame.method) {
          this.requests.push(frame)
          if (frame.method === "thread/start") {
            this.pendingStartId = frame.id
            this.startObserved.resolve()
            if (this.startMode !== "held") queueMicrotask(() => this.acceptStart())
          } else if (this.providerMode) {
            queueMicrotask(() => this.providerRequest(frame))
          }
        } else {
          this.responses.push(frame)
          const id = frame.id as string | number
          this.replies.get(id)?.(frame); this.replies.delete(id)
        }
      }
    })
  }
  private providerRequest(frame: Record<string, unknown>) {
    const reply = (result: unknown) => this.send({ id: frame.id, result })
    if (frame.method === "initialize") return reply({ userAgent: "codex-cli/0.160.0" })
    if (frame.method === "account/read") return reply({ account: { type: "chatgpt", id: "acct_exact", email: "synthetic@example.test", planType: "plus" } })
    if (frame.method === "account/rateLimits/read") return reply({ rateLimits: null })
    if (frame.method === "model/list") return reply({ models: [{ id: "gpt-5.6-sol", supportedReasoningEfforts: ["low", "high"] }], nextCursor: null })
    if (frame.method === "skills/list" || frame.method === "permissionProfile/list") return reply({ data: [] })
    if (frame.method === "config/read") return reply({ config: { developer_instructions: "Personal native instructions remain authoritative." }, origins: {}, layers: null })
    if (frame.method === "turn/start") {
      reply({ turn: { id: "native-turn" } })
      this.send({ method: "turn/started", params: { threadId: nativeThreadId, turn: { id: "native-turn" } } })
      void this.call("provider-native-call").then(() => {
        this.send({ method: "item/completed", params: { threadId: nativeThreadId, turnId: "native-turn",
          item: { id: "assistant", type: "agentMessage", text: "Controlled native response" } } })
        this.send({ method: "turn/completed", params: { threadId: nativeThreadId, turn: { id: "native-turn", status: "completed" } } })
        if (this.lateAfterTerminal) void this.call("after-native-terminal")
      })
      return
    }
    if (typeof frame.id === "number") this.send({ id: frame.id, error: { code: -32601, message: "Controlled unsupported request" } })
  }
  send(frame: Record<string, unknown>) { this.stdout.write(JSON.stringify(frame) + "\n") }
  acceptStart() {
    if (this.startMode === "rejected") this.send({ id: this.pendingStartId, error: { code: -32001, message: "Controlled start refusal" } })
    else this.send({ id: this.pendingStartId, result: { thread: this.startMode === "missing_id" ? {} : { id: nativeThreadId } } })
  }
  call(callId: string, tool = "inspect_thread", threadId: string | null = nativeThreadId, args: Record<string, unknown> = { threadId: "worker" }) {
    const reply = new Promise<Record<string, unknown>>(resolve => this.replies.set(callId, resolve))
    this.send({ id: callId, method: "item/tool/call", params: { ...(threadId ? { threadId } : {}), tool, arguments: args } })
    return reply
  }
  kill() { this.close(); return true }
  stopOwned = async () => { this.close(); return true }
  waitOwnedClosed = async () => this.closed
  private close() {
    if (this.closed) return
    this.closed = true
    this.stdout.end(); this.stderr.end(); this.emit("exit", 0); this.emit("close", 0, null)
  }
}

async function fixture(t: test.TestContext, startMode: ConstructorParameters<typeof OwnedAppServerChild>[0] = "accepted") {
  const child = new OwnedAppServerChild(startMode), controller = new AbortController()
  const workspaceRoot = CODEVALANCHE_TEST_ISOLATED_ROOT
  const calls: { input: Parameters<NonNullable<CodevalancheDesktopPeerHost["projects"]>["request"]>[0]; context: unknown;
    installed: ReturnType<typeof readCodevalancheProjectsInstalledInvocation> }[] = []
  const tools = [structuredClone(definition)]
  const host: CodevalancheDesktopPeerHost = { legacyEnabled: false, request: async () => assert.fail("legacy route must not execute"), projects: {
    tools, instructions, request: async (input, _signal, context) => {
      const installed = readCodevalancheProjectsInstalledInvocation(context, { runId: input.runId, workspaceRoot: input.workspaceRoot,
        callId: input.callId, tool: input.tool })
      calls.push({ input, context, installed })
      return installed ? { ok: true, result: { receivedOriginalInstallation: true } } : { ok: false, error: "installation_proof_missing" }
    },
  } }
  let installation: InstalledHandle | null = null, currentThread = nativeThreadId, transportLive = true
  let session: CodevalancheDesktopCodexCliAppServerSession
  const routerInput: Parameters<typeof createCodexCliServerRequestRouter>[0] & { getProjectsInstalledOffer: () => InstalledHandle | null } = {
    runId, traceRunId: runId, workspaceRoot, signal: controller.signal, getSession: () => session,
    getThreadId: () => currentThread, getTurnId: () => "native-turn", emitProtocolEvent() {}, emitApprovalRequested() {},
    computerUseOffered: false, peerHost: host, pendingFileChangePaths: new Map(), pendingUserQuestion: { current: null },
    canRelayQuestion: () => false, setInteractiveLimitation() {}, turnSteerTimeoutMs: undefined, defaultTurnSteerTimeoutMs: 1000,
    getProjectsInstalledOffer: () => installation,
  }
  const route = createCodexCliServerRequestRouter(routerInput)
  session = new CodevalancheDesktopCodexCliAppServerSession({ child, expectedRunId: runId, expectedNativeBinding: child.nativeBinding,
    args: [], cwd: workspaceRoot, env: { CODEX_HOME: workspaceRoot }, executablePath: process.execPath, platform: process.platform,
    signal: controller.signal, onServerRequest: route, onFatal() { transportLive = false }, terminateProcessTree: () => false })
  t.after(async () => { installation?.close(); await session.dispose() })
  const dynamicTools = listCodexCliOfferedDynamicTools({ computerUse: false, peerHost: host })
  const input: Parameters<typeof prepareCodexRunThread>[0] & { projectsInstallation: {
    runId: string; workspaceRoot: string; tools: readonly CodevalanchePeerMcpToolDefinition[]; current: () => boolean
  } } = { session, stored: null, parameters: { cwd: workspaceRoot }, dynamicTools, permissionProfileId: null,
    askForApprovalSettings: null, personalConfig: { developer_instructions: "Personal native instructions remain authoritative." },
    projectsOffer: true, projectsInstructions: instructions, timeoutMs: 1000, traceRunId: runId,
    projectsInstallation: { runId, workspaceRoot, tools, current: () => transportLive && !controller.signal.aborted } }
  const prepare = async () => {
    const prepared = await prepareCodexRunThread(input)
    installation = Reflect.get(prepared, "projectsInstalledOffer") as InstalledHandle | undefined ?? null
    currentThread = prepared.threadId
    return prepared
  }
  return { child, session, host, calls, tools, dynamicTools, input, prepare, controller,
    setCurrentThread(value: string) { currentThread = value }, closeInstallation() { installation?.close() },
    installation: () => installation }
}

test("fresh Codex actual start ACK and decoded native tool call carry the original private installed offer", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const prepared = await f.prepare()
  assert.equal(prepared.threadId, nativeThreadId)
  const start = f.child.requests.find(frame => frame.method === "thread/start")!.params as Record<string, unknown>
  assert.deepEqual(start.dynamicTools, f.dynamicTools)
  assert.equal(start.developerInstructions, "Personal native instructions remain authoritative.\n\n" + instructions)
  const reply = await f.child.call("actual-native-tool-call")
  assert.equal((reply.result as { success: boolean }).success, true, JSON.stringify(reply))
  assert.equal(f.calls.length, 1)
  const actual = f.calls[0]
  assert.ok(actual.installed, "actual native invocation must carry a genuine opaque installation context")
  assert.equal(actual.installed.transport, "codex_dynamic")
  assert.equal(actual.installed.holder.kind, "codex_thread")
  assert.equal(actual.installed.holder.projectsSessionKeyRef, "projects-native-session:54e0569bdd26caddb2defce7286e546f88b7ffef420a44b2715e9229130a96d9")
  assert.deepEqual(actual.installed.tools, [definition])
  assert.equal(actual.installed.instructions, instructions)
  assert.equal(Object.hasOwn(actual.input.arguments, "privateContext"), false)
  assert.doesNotMatch(JSON.stringify(actual.installed.holder), new RegExp(nativeThreadId))
})

test("native Projects calls before the actual thread start ACK have no installation and no handler effect", { timeout: 5000 }, async t => {
  const f = await fixture(t, "held"), pending = f.prepare()
  await f.child.startObserved.promise
  const early = await f.child.call("before-start-ack")
  assert.equal((early.result as { success: boolean }).success, false)
  assert.equal(f.calls.length, 0)
  f.child.acceptStart()
  await pending
  const accepted = await f.child.call("after-start-ack")
  assert.equal((accepted.result as { success: boolean }).success, true)
  assert.equal(f.calls.length, 1)
})

for (const mode of ["rejected", "missing_id"] as const) test(`a ${mode} actual start reply cannot install Projects declarations`, { timeout: 5000 }, async t => {
  const f = await fixture(t, mode)
  await assert.rejects(f.prepare(), mode === "missing_id" ? { message: "codex_cli_thread_start_identity_missing" } : { code: "request_failed" })
  assert.equal(f.installation(), null)
  assert.equal(((await f.child.call(`after-${mode}`)).result as { success: boolean }).success, false)
  assert.equal(f.calls.length, 0)
})

for (const thread of ["other-native-thread", null] as const) test(`a ${thread ?? "missing"} native thread cannot use the accepted thread's installed offer`, { timeout: 5000 }, async t => {
  const f = await fixture(t)
  await f.prepare()
  const reply = await f.child.call("wrong-thread", "inspect_thread", thread)
  assert.equal((reply.result as { success: boolean }).success, false)
  assert.equal(f.calls.length, 0)
})

test("the original installed schema survives current-host offer changes without lending newly added tools", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  await f.prepare()
  f.tools.splice(0, 1, { ...structuredClone(definition), name: "uninstalled_future_tool" })
  assert.equal(((await f.child.call("original-installed")).result as { success: boolean }).success, true)
  assert.deepEqual(f.calls[0].installed!.tools, [definition])
  assert.equal(((await f.child.call("new-uninstalled", "uninstalled_future_tool")).result as { success: boolean }).success, false)
  assert.equal(f.calls.length, 1)
  const invalid = await f.child.call("changed-schema", "inspect_thread", nativeThreadId, { threadId: "worker", futureArgument: "not installed" })
  assert.equal((invalid.result as { success: boolean }).success, false)
  assert.equal(f.calls.length, 1)
})

test("opaque invocation copies and wrong call binding cannot become native installation proof", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  await f.prepare(); await f.child.call("bound-call")
  const actual = f.calls[0], call = { runId, workspaceRoot: CODEVALANCHE_TEST_ISOLATED_ROOT, callId: "bound-call", tool: "inspect_thread" }
  assert.ok(readCodevalancheProjectsInstalledInvocation(actual.context, call))
  assert.equal(readCodevalancheProjectsInstalledInvocation(structuredClone(actual.context), call), null)
  assert.equal(readCodevalancheProjectsInstalledInvocation({ ...actual.context as object }, call), null)
  assert.equal(readCodevalancheProjectsInstalledInvocation(actual.context, { ...call, callId: "other-call" }), null)
  assert.equal(f.installation()!.observe({ session: {}, threadId: nativeThreadId, ...call }), undefined)
})

for (const end of ["close", "abort", "dispose"] as const) test(`actual ${end} permanently invalidates the native installed invocation`, { timeout: 5000 }, async t => {
  const f = await fixture(t)
  await f.prepare(); await f.child.call("original-call")
  const actual = f.calls[0], call = { runId, workspaceRoot: CODEVALANCHE_TEST_ISOLATED_ROOT, callId: "original-call", tool: "inspect_thread" }
  if (end === "close") f.closeInstallation()
  else if (end === "abort") f.controller.abort("actual-test-stop")
  else await f.session.dispose()
  assert.equal(readCodevalancheProjectsInstalledInvocation(actual.context, call), null)
  if (end === "close") {
    const later = await f.child.call("closed-installation")
    assert.equal((later.result as { success: boolean }).success, false)
    assert.equal(f.calls.length, 1)
  }
})

test("Projects resume and fork keep the exact refusal and issue zero new native declarations", async t => {
  const f = await fixture(t)
  for (const resume of [{ stored: { threadId: "persisted" } }, { fork: { threadId: "persisted", lastTurnId: "turn" } }]) {
    await assert.rejects(prepareCodexRunThread({ ...f.input, ...resume }), { message: "projects_native_resume_tool_offer_unqualified" })
    assert.deepEqual(f.child.requests, [])
    assert.equal(f.installation(), null)
  }
})

test("a real decoded AppServer protocol failure permanently invalidates the installed invocation", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  await f.prepare(); await f.child.call("before-native-fatal")
  const actual = f.calls[0]
  f.child.send({ id: 999999, result: {} }) // No such actual pending native request.
  assert.equal(f.session.isTransportCurrent(), false)
  assert.equal(readCodevalancheProjectsInstalledInvocation(actual.context,
    { runId, workspaceRoot: CODEVALANCHE_TEST_ISOLATED_ROOT, callId: "before-native-fatal", tool: "inspect_thread" }), null)
})
