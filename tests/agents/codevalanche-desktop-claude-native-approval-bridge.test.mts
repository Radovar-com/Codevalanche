import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import test from "node:test"

import { buildClaudeCliArgs } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"
import { prepareCodevalancheDesktopClaudePermissionBridge } from "../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"
import { CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION } from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import * as nativeApprovalBridge from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { resolveCodevalancheDesktopNativeApproval } from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"

// #56 (owner GO, 11 Oct 2026): Claude Code asks on stdio; the MCP prompt tool is gone.
test("Claude argv preserves the selected native mode and asks for permission on stdio", () => {
  assert.deepEqual(buildClaudeCliArgs({
    model: "claude-sonnet-5",
    sessionId: "session-1",
    resume: false,
    permissionMode: "manual",
    mcpConfigPath: "/tmp/codevalanche-mcp.json",
    permissionPromptTool: "stdio",
  }), [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // F1 + Astra 11: a folder nobody trusted keeps its own Claude settings unread, its hooks off and its MCP servers out.
    "--setting-sources", "user", "--settings", '{"disableAllHooks":true}',
    "--strict-mcp-config", "--mcp-config", "/tmp/codevalanche-mcp.json",
    "--model", "claude-sonnet-5",
    "--permission-mode", "manual",
    "--permission-prompt-tool", "stdio",
    "--session-id", "session-1",
  ])
})

test("#56: the run's MCP server carries no permission prompt — approval_prompt is an unknown tool and raises no card", async () => {
  const approvals: string[] = []
  const plan = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run-claude-approval",
    workspaceRoot: path.join(os.tmpdir(), "codevalanche-claude-workspace"),
    emit: {
      started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {},
      approvalRequested(request) { approvals.push(request.approvalId) },
    },
  })
  assert.equal("permissionPromptTool" in plan, false)
  let child: ReturnType<typeof spawn> | null = null
  try {
    const config = JSON.parse(await readFile(plan.mcpConfigPath, "utf8"))
    const serverConfig = config.mcpServers.codevalanche_permission
    assert.equal("CODEVALANCHE_PERMISSION_PROMPT_ENABLED" in serverConfig.env, false)
    child = spawn(serverConfig.command, serverConfig.args, {
      env: { ...process.env, ...serverConfig.env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    const lines = readline.createInterface({ input: child.stdout! })
    const responses = new Map<number, (value: Record<string, unknown>) => void>()
    lines.on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>
      if (typeof message.id === "number") responses.get(message.id)?.(message)
    })
    const request = (id: number, method: string, params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve) => {
      responses.set(id, resolve)
      child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
    await request(1, "initialize", {})
    const response = await request(2, "tools/call", {
      name: "approval_prompt",
      arguments: { tool_name: "Write", input: { file_path: "index.html", content: "ok" } },
    })
    assert.deepEqual(response.error, { code: -32602, message: "Unknown Codevalanche MCP tool" })
    assert.deepEqual(approvals, [])
    // A permission-shaped body posted straight to the listener is refused too, with no card.
    const posted = await fetch(serverConfig.env.CODEVALANCHE_PERMISSION_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${serverConfig.env.CODEVALANCHE_PERMISSION_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ tool_name: "Write", input: { file_path: "index.html" } }),
    })
    assert.equal(posted.status, 500)
    assert.deepEqual(await posted.json(), { message: "claude_permission_bridge_tool_unknown" })
    assert.deepEqual(approvals, [])
  } finally {
    child?.kill()
    await plan.cleanup()
  }
})

test("Claude MCP exposes Computer Use only with a native host and returns screenshot image content", async () => {
  let nativeEnvelope: Record<string, unknown> | null = null
  const plan = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run-claude-computer",
    workspaceRoot: path.join(os.tmpdir(), "codevalanche-claude-computer"),
    emit: { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {}, approvalRequested() {} },
    computerUseHost: {
      async request(envelope) {
        nativeEnvelope = envelope as unknown as Record<string, unknown>
        return {
          protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
          requestId: envelope.requestId,
          response: {
            type: "observation",
            observation: {
              id: "observation-claude-1",
              targetId: "target-claude-1",
              capturedAtMs: 2,
              screenshot: {
                id: "shot-claude-1",
                mimeType: "image/png",
                dataBase64: "Y2xhdWRlLXBuZw==",
                width: 120,
                height: 90,
                originX: 0,
                originY: 0,
                scaleFactor: 1,
              },
              accessibility: { tree: "button Save", focusedElement: null, selectedText: null },
            },
          },
        }
      },
      stop: async () => undefined,
    },
  })
  let child: ReturnType<typeof spawn> | null = null
  try {
    const config = JSON.parse(await readFile(plan.mcpConfigPath, "utf8"))
    const serverConfig = config.mcpServers.codevalanche_permission
    child = spawn(serverConfig.command, serverConfig.args, {
      env: { ...process.env, ...serverConfig.env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    const lines = readline.createInterface({ input: child.stdout })
    const responses = new Map<number, (value: Record<string, unknown>) => void>()
    lines.on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>
      if (typeof message.id === "number") responses.get(message.id)?.(message)
    })
    const request = (id: number, method: string, params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve) => {
      responses.set(id, resolve)
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })

    await request(1, "initialize", {})
    const listed = await request(2, "tools/list", {})
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools
    assert.equal(tools.some((tool) => tool.name === "computer_observe"), true)
    const response = await request(3, "tools/call", {
      name: "computer_observe",
      arguments: { sessionId: "session-claude-1" },
    })

    assert.equal((nativeEnvelope as { runId: string }).runId, "run-claude-computer")
    assert.equal((nativeEnvelope as { turnId: string }).turnId, "claude:run-claude-computer")
    assert.deepEqual((response.result as { content: unknown[] }).content.map((item) => (item as { type: string }).type), ["text", "image"])
    assert.deepEqual((response.result as { content: unknown[] }).content[1], {
      type: "image",
      data: "Y2xhdWRlLXBuZw==",
      mimeType: "image/png",
    })
  } finally {
    child?.kill()
    await plan.cleanup()
  }
})

test("Claude MCP lists no tool at all when no native host is attached (#56: no approval_prompt)", async () => {
  const plan = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run-claude-no-computer",
    workspaceRoot: path.join(os.tmpdir(), "codevalanche-claude-no-computer"),
    emit: { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {}, approvalRequested() {} },
  })
  let child: ReturnType<typeof spawn> | null = null
  try {
    const config = JSON.parse(await readFile(plan.mcpConfigPath, "utf8"))
    const serverConfig = config.mcpServers.codevalanche_permission
    child = spawn(serverConfig.command, serverConfig.args, {
      env: { ...process.env, ...serverConfig.env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    const lines = readline.createInterface({ input: child.stdout })
    const listed = new Promise<Record<string, unknown>>((resolve) => {
      lines.on("line", (line) => {
        const message = JSON.parse(line) as Record<string, unknown>
        if (message.id === 1) resolve(message)
      })
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`)
    const response = await listed
    const tools = (response.result as { tools: Array<{ name: string }> }).tools
    assert.deepEqual(tools.map((tool) => tool.name), [])
  } finally {
    child?.kill()
    await plan.cleanup()
  }
})

test("native approval wait is cancelled by its run signal and releases its exact identity", async () => {
  const controller = new AbortController()
  const pending = nativeApprovalBridge.waitForCodevalancheDesktopNativeApproval({
    runId: "run-cancelled",
    approvalId: "approval-cancelled",
    harnessId: "claude-code",
    method: "Write",
    scope: "fs.write",
    signal: controller.signal,
  } as never)

  controller.abort("user_cancelled")

  await assert.rejects(
    Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("approval_cancel_timeout")), 100)),
    ]),
    /native_approval_cancelled/,
  )
  assert.equal(resolveCodevalancheDesktopNativeApproval({
    runId: "run-cancelled",
    approvalId: "approval-cancelled",
    scope: "fs.write",
    decision: "allow_once",
  } as never), false)
})

test("native approval decisions fail closed on malformed bodies", () => {
  const parse = (nativeApprovalBridge as unknown as {
    parseCodevalancheDesktopNativeApprovalDecisionInput?: (value: unknown) => unknown
  }).parseCodevalancheDesktopNativeApprovalDecisionInput
  assert.equal(typeof parse, "function")
  if (!parse) return

  for (const invalid of [
    null,
    {},
    { approvalId: "approval-1", scope: "fs.write" },
    { approvalId: "approval-1", scope: "fs.write", grant: "invented" },
    { approvalId: "approval-1", scope: "invented", grant: "auto" },
  ]) {
    assert.deepEqual(parse(invalid), { ok: false, error: "native_approval_input_invalid" })
  }
  assert.deepEqual(parse({ approvalId: "approval-1", scope: "fs.write", grant: "auto" }), {
    ok: true,
    approvalId: "approval-1",
    scope: "fs.write",
    grant: "auto",
    decision: "allow_once",
  })
})

test("Claude permission bridge cleanup cancels an active tool call before closing", async () => {
  // #56: permissions left this bridge; what can still be in flight at cleanup is a tool call (here a peer call).
  const calls: string[] = []
  const plan = await prepareCodevalancheDesktopClaudePermissionBridge({
    runId: "run-cleanup",
    workspaceRoot: path.join(os.tmpdir(), "codevalanche-claude-cleanup"),
    emit: { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {}, approvalRequested() {} },
    peerHost: {
      request(call, signal) {
        calls.push(call.callId)
        return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("peer_call_cancelled")), { once: true }))
      },
    },
  })
  const config = JSON.parse(await readFile(plan.mcpConfigPath, "utf8"))
  const serverConfig = config.mcpServers.codevalanche_permission
  const pendingResponse = fetch(serverConfig.env.CODEVALANCHE_PERMISSION_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${serverConfig.env.CODEVALANCHE_PERMISSION_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ kind: "peer", callId: "call-cleanup", tool: "codevalanche_list_tasks", arguments: {} }),
  }).then(
    async (response) => ({ kind: "response" as const, status: response.status, body: await response.json() }),
    (error) => ({ kind: "closed" as const, message: error instanceof Error ? error.message : String(error) }),
  )
  await waitFor(() => calls.length === 1)

  await Promise.race([
    plan.cleanup(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("permission_bridge_cleanup_timeout")), 1_000)),
  ])
  const result = await Promise.race([
    pendingResponse,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("permission_response_settle_timeout")), 1_000)),
  ])
  if (result.kind === "response") {
    assert.equal(result.status, 500)
    assert.deepEqual(result.body, { message: "peer_call_cancelled" })
  } else {
    assert.match(result.message, /fetch failed|socket|closed|terminated/i)
  }
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition_timeout")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
