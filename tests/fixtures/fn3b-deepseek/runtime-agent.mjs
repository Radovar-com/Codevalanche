// Transport fixture only: it never claims an upstream/model execution.
import { spawn } from "node:child_process"
import { writeFileSync, renameSync } from "node:fs"
import { createInterface } from "node:readline"

const scenario = process.env.FN3B_SCENARIO || "success"
const receiptPath = process.env.FN3B_RECEIPT
if (!receiptPath) throw new Error("fixture receipt path required")
const descendant = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
  stdio: "ignore", windowsHide: true,
})
const receipt = {
  scenario, pid: process.pid, descendantPid: descendant.pid,
  argv: process.argv.slice(1), execArgv: process.execArgv, cwd: process.cwd(), frames: [], replies: [],
  // Explicit fixture-owned names only. Never enumerate the ambient environment.
  env: Object.fromEntries([
    "FN3B_SCENARIO", "HOME", "APPDATA", "LOCALAPPDATA", "DSH_MODEL_API_KEY", "DSH_MODEL_BASE_URL", "DSH_MODEL_ID",
    "DSH_WORKSPACE_ROOT", "DSH_SESSIONS_ROOT", "DSH_PERMISSION_MODE", "NODE_ENV", "PORT", "CODEVALANCHE_SESSION_SECRET", "OPENAI_API_KEY",
  ].filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
}
function save() {
  writeFileSync(`${receiptPath}.next`, JSON.stringify(receipt, null, 2))
  renameSync(`${receiptPath}.next`, receiptPath)
}
save()
descendant.on("error", error => { receipt.descendantError = error.message; save() })
const keepAlive = setInterval(() => {}, 1000)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const update = text => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "runtime-session-ș", update: { content: { text } } } })
const frame = value => process.stdout.write(`${JSON.stringify(value)}\n`)
async function splitFrame(value) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`)
  const position = bytes.indexOf(Buffer.from("ș"))
  if (position < 0) { process.stdout.write(bytes); return }
  process.stdout.write(bytes.subarray(0, position + 1))
  await sleep(15)
  process.stdout.write(bytes.subarray(position + 1))
}
const reply = (id, result) => frame({ jsonrpc: "2.0", id, result })
const permission = id => ({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
  sessionId: "runtime-session-ș", options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
  toolCall: { title: "Read fixture ANSWER.txt", kind: "read", rawInput: { path: "ANSWER.txt" }, locations: [{ path: "ANSWER.txt" }] },
} })
let promptId
const permissionId = "permission/opaque-ș"
async function onFrame(value) {
  receipt.frames.push(value); save()
  if (value.method === "initialize") {
    if (scenario === "never-handshake") return
    if (scenario === "exit-handshake") { process.exit(0) }
    reply(value.id, { protocolVersion: 1, agentInfo: { name: "fn3b-transport-fixture", version: "1" } })
  } else if (value.method === "session/new") {
    reply(value.id, { sessionId: "runtime-session-ș" })
  } else if (value.method === "session/prompt") {
    promptId = value.id
    if (scenario === "prompt-hang") return
    if (scenario === "parserfatal") { process.stdout.write(Buffer.from([0xff, 0x0a])); return }
    if (scenario === "duplicatepermission") {
      process.stdout.write(`${JSON.stringify(permission(permissionId))}\n${JSON.stringify(permission(permissionId))}\n`)
      return
    }
    if (scenario === "approval-hang" || scenario === "approval-stream") {
      frame(permission(permissionId))
      await splitFrame(update("Still streaming ș while approval is pending. "))
      if (scenario === "approval-hang") return
      return // An explicit parent decision completes this branch below.
    }
    if (scenario === "rpc-error") {
      frame({ jsonrpc: "2.0", id: promptId, error: { code: 500, message: "fixture RPC failure" } }); return
    }
    if (scenario === "empty") { reply(promptId, { stopReason: "end_turn" }); return }
    frame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "runtime-session-ș", update: {
      sessionUpdate: "tool_call", toolCallId: "runtime-tool", title: "Read fixture", kind: "read", rawInput: { path: "ANSWER.txt" },
    } } })
    await splitFrame(update("Răspuns ș ț 🦀 — exact."))
    reply(promptId, { stopReason: "end_turn" })
  } else if (value.id === permissionId && value.result) {
    receipt.replies.push(value); save()
    // Wait for the independently started partial UTF-8 update to finish, so a
    // reply can never corrupt that frame by interleaving JSON bytes.
    await sleep(35)
    frame(update("Decision received."))
    reply(promptId, { stopReason: "end_turn" })
  }
}
const input = createInterface({ input: process.stdin })
input.on("line", line => { void onFrame(JSON.parse(line)).catch(error => { process.stderr.write(`${error.stack}\n`); process.exit(2) }) })
