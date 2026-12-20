// Fake ONLY the native CLI boundary. The app's provider, run owner, UI and
// transcript persistence execute normally. No account, model or network.
import readline from "node:readline"
import { randomUUID } from "node:crypto"
const send = value => process.stdout.write(JSON.stringify(value) + "\n")
let threadId = "", turnId = "", timer, pendingPrompt = ""
function finish() {
  const marker = /OFFLINE_[A-Z_]+/u.exec(pendingPrompt)?.[0] ?? "OFFLINE_REPLY"
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "answer", delta: marker } })
  send({ method: "item/completed", params: { threadId, turnId, item: { id: "answer", type: "agentMessage", text: `Fixture answer ${marker}` } } })
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: { totalTokens: 12 }, total: { inputTokens: 8, outputTokens: 4 }, modelContextWindowTokens: 200000 } } })
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })
}
// Model completion is controlled on the fixture's private IPC channel. It
// never injects an unsolicited JSON-RPC response into the app's stdio stream.
process.on("message", message => { if (message?.action === "finish") finish() })
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (id === "fixture-approval") { if (params?.decision === "accept" || JSON.parse(line).result?.decision === "accept") finish(); return }
  if (id === undefined) return
  if (method === "turn/steer") return send({ id, error: { code: -32601, message: "fixture turn does not accept steering" } })
  if (method === "initialize") return send({ id, result: { userAgent: "offline-fake/0.156.1" } })
  if (method === "model/list") return send({ id, result: { models: [{ id: "gpt-5.6-sol", supportedReasoningEfforts: ["low", "medium", "high"] }], nextCursor: null } })
  if (method === "skills/list") return send({ id, result: { data: [] } })
  if (method === "permissionProfile/list") return send({ id, result: { data: [], nextCursor: null } })
  if (method === "account/read") return send({ id, result: { account: { type: "chatgpt", email: "fixture@example.invalid", planType: "plus" }, requiresOpenaiAuth: false } })
  if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
    threadId = method === "thread/resume" ? params.threadId : randomUUID()
    send({ id, result: { thread: { id: threadId }, approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } } })
    for (const key of Object.keys(params.config ?? {}).filter(k => k.endsWith(".enabled") && params.config[k] === true)) send({ method: "mcpServer/startupStatus/updated", params: { threadId, name: key.split(".")[1], status: "ready", error: null } })
    return
  }
  if (method === "turn/interrupt") { clearTimeout(timer); send({ id, result: {} }); send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } }); return }
  if (method === "turn/start") {
    turnId = randomUUID()
    const prompt = params.input.filter(p => p.type === "text").map(p => p.text).join("\n")
    pendingPrompt = prompt
    send({ id, result: { turn: { id: turnId } } })
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } })
    send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "answer", delta: "Fixture answer " } })
    if (prompt.includes("OFFLINE_APPROVAL")) {
      send({ id: "fixture-approval", method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "command", command: "printf ASTRA75_APPROVED", cwd: process.cwd(), reason: "Confirmă acțiunea de probă" } }); return
    }
    if (prompt.includes("OFFLINE_HOLD")) return
    timer = setTimeout(finish, 150)
    return
  }
  send({ id, result: {} })
}).on("close", () => { clearTimeout(timer); process.exit(0) })
