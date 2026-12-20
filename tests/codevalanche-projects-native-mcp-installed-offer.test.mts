import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { prepareCodevalancheDesktopClaudePermissionBridge } from "../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"
import * as installed from "../lib/desktop/codevalancheDesktopProjectsInstalledOffer.ts"

const tool = { name: "inspect_native_obligation", description: "Read original native observations", inputSchema: { type: "object", properties: {}, additionalProperties: false } }
const emit = { started() {}, stdout() {}, stderr() {}, evidence() {}, approvalRequested() {}, exited() {} } as never

for (const family of ["gemini", "zcode"] as const) test(`native MCP ${family}: actual private plan and owned holder need accepted session; copied wire and later identities cannot qualify`, async t => {
  const capture = (installed as Record<string, unknown>).captureCodevalancheProjectsNativeMcpInstalledOffer
  assert.equal(typeof capture, "function", "native MCP installation must have an actual transport attachment seam")
  const seen: { input: any; context: unknown }[] = []
  const root = process.cwd(), runId = `native-mcp-${family}`
  const plan = await prepareCodevalancheDesktopClaudePermissionBridge({ runId, workspaceRoot: root, emit,
    peerHost: { legacyEnabled: false, request: async () => assert.fail("legacy handler"), projects: { tools: [tool], instructions: "Original native protocol",
      request: async (input, _signal, context) => { seen.push({ input, context }); return { ok: true, result: {} } } } } })
  t.after(() => plan.cleanup())
  const server = plan.mcpServer!, config = JSON.parse(readFileSync(plan.mcpConfigPath, "utf8"))
  assert.ok(Object.values(config.mcpServers).some(value => JSON.stringify(value) === JSON.stringify(server)))
  const wire = family === "gemini" ? { kind: "gemini_defaults", defaultsPath: plan.mcpConfigPath, command: process.execPath, args: ["controlled-native-cli"], cwd: root }
    : { kind: "zcode_create", mcpServers: [{ name: "codevalanche_peer", command: server.command, args: [...server.args],
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })), isolation: "session" }] }
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  let open = true, current = true; child.once("exit", () => { open = false })
  t.after(async () => { child.stdin.end(); if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill() }) })
  const make = capture as (...args: any[]) => any
  assert.throws(() => make({ plan: { ...plan }, family, runId, workspaceRoot: root, wire, current: () => open }), /projects_installed_offer/)
  const wrongWire = family === "gemini" ? { ...wire, defaultsPath: plan.mcpConfigPath + "-foreign" }
    : { ...wire, mcpServers: [{ ...wire.mcpServers![0], command: "foreign-mcp-server" }] }
  assert.throws(() => make({ plan, family, runId, workspaceRoot: root, wire: wrongWire, current: () => open }), /projects_installed_offer/)
  const originalCommand = server.command
  ;(server as { command: string }).command = "foreign-server-after-preparation"
  const mutatedWire = family === "gemini" ? wire : { ...wire,
    mcpServers: [{ ...wire.mcpServers![0], command: "foreign-server-after-preparation" }] }
  try {
    assert.throws(() => make({ plan, family, runId, workspaceRoot: root, wire: mutatedWire, current: () => open }),
      /projects_installed_offer/, "mutable plan metadata cannot rewrite the original issuer's installed server")
  } finally { (server as { command: string }).command = originalCommand }
  const holder = make({ plan, family, runId, workspaceRoot: root, wire, current: () => open && current })
  const post = async (callId: string) => {
    const response = await fetch(server.env.CODEVALANCHE_PERMISSION_URL, { method: "POST",
      headers: { authorization: `Bearer ${server.env.CODEVALANCHE_PERMISSION_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "peer", tool: tool.name, arguments: {}, callId }) })
    assert.equal(response.status, 200); await response.text()
    const actual = seen.at(-1)!
    return installed.readCodevalancheProjectsInstalledInvocation(actual.context,
      { runId: actual.input.runId, workspaceRoot: actual.input.workspaceRoot, callId: actual.input.callId, tool: actual.input.tool })
  }
  assert.equal(await post("prepared"), null)
  holder.attachActualOwner(child)
  assert.equal(await post("attached-before-ack"), null)
  const sessionId = `actual-${family}-session`
  holder.bindAcceptedSession(sessionId)
  const actual = await post("accepted")
  assert.equal(actual?.transport, `${family}_mcp`)
  assert.equal(actual?.holder.kind, "native_mcp")
  assert.ok(actual)
  assert.equal((actual.holder as any).family, family)
  assert.equal(actual?.holder.originalRunId, runId)
  assert.equal(actual?.holder.projectsSessionKeyRef, `projects-native-session:${createHash("sha256").update(JSON.stringify(sessionId)).digest("hex")}`)
  assert.equal(installed.readCodevalancheProjectsInstalledInvocation({ ...(seen.at(-1)!.context as object) },
    { runId, workspaceRoot: root, callId: "accepted", tool: tool.name }), null)
  const proof = seen.at(-1)!, binding = { runId, workspaceRoot: root, callId: "accepted", tool: tool.name }
  current = false
  assert.equal(installed.readCodevalancheProjectsInstalledInvocation(proof.context, binding), null)
  current = true
  assert.equal(installed.readCodevalancheProjectsInstalledInvocation(proof.context, binding), null,
    "observed native-holder retirement cannot revive by restoring a callback")
  assert.throws(() => holder.bindAcceptedSession("different-native-session"), /projects_installed_offer/)
  assert.equal(await post("identity-drift"), null)
  holder.close()
})
