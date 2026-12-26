// H-L10B-02: the Responses facade replays ONE model turn as SEVERAL assistant chat messages (text, then one message per
// parallel call). The real chat templates of the catalog models then mis-pair or mis-render the history:
//   Gemma 4 26B-A4B (real GGUF template, real llama-server b10453 /apply-template, body captured from the real Codex 0.156.1):
//     "<|tool_call>call:exec_command{ls}<tool_call|><|tool_response><|tool_call>call:exec_command{pwd}<tool_call|>
//      <|tool_response>response:unknown{...}<tool_response|><|tool_response>response:exec_command{...}"
//   (a dangling <|tool_response> after the first call, and the first result attributed to "unknown").
// The Anthropic facade already keeps one assistant message with N tool_calls (Claude parallel calls render correctly).
//
// Run (worktree root, PowerShell, node v24.24.0):
//   node --experimental-strip-types --experimental-specifier-resolution=node --test --test-concurrency=1 tests/local-models/codevalanche-local-engine-facade-assistant-turns.test.mts
import assert from "node:assert/strict"
import test, { after, before, describe } from "node:test"
import { startStack, MODEL_TAG, prerequisites, type Stack } from "../helpers/localEngineFacadeStack.mts"

describe("H-L10B-02 native Windows facade", { skip: process.platform !== "win32" }, () => {

let stack: Stack
before(async () => {
  const miss = prerequisites(); if (miss) throw new Error(`apparatus prerequisite missing: ${miss}`)
  stack = await startStack({ label: "H-L10B-02" })
})
after(async () => { await stack?.stop() })

async function forwardedMessages(input: unknown[]): Promise<any[]> {
  const before = stack.bodies().length
  const r = await stack.responses({ model: MODEL_TAG, input, stream: true }, { timeoutMs: 30_000 })
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const mine = stack.bodies().slice(before)
  assert.equal(mine.length, 1, "exactly one upstream request")
  return mine[0]!.body.messages
}
const roles = (messages: any[]) => messages.map((m) => `${m.role}${m.tool_calls ? `(${m.tool_calls.map((c: any) => c.id).join("+")})` : ""}`).join(" > ")
const user = { type: "message", role: "user", content: [{ type: "input_text", text: "Run ls and pwd" }] }
const call = (id: string, cmd: string) => ({ type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd }) })
const out = (id: string, text: string) => ({ type: "function_call_output", call_id: id, output: text })

test("control: one function_call replays as user > assistant(call) > tool", async () => {
  const messages = await forwardedMessages([user, call("call_p1", "ls"), out("call_p1", "README.md")])
  assert.equal(roles(messages), "user > assistant(call_p1) > tool")
})

test("two parallel function_call items (one model turn) must replay as ONE assistant message carrying both tool_calls", async () => {
  const messages = await forwardedMessages([user, call("call_p1", "ls"), call("call_p2", "pwd"), out("call_p1", "README.md"), out("call_p2", "/tmp/ws")])
  assert.equal(
    roles(messages),
    "user > assistant(call_p1+call_p2) > tool > tool",
    `the model produced one turn with two calls; the template pairs each result with the call in the SAME assistant message, so the history must be one assistant message. Got: ${roles(messages)}`,
  )
})

test("an assistant text item followed by its function_call (same model turn) must replay as ONE assistant message with content and tool_calls", async () => {
  const text = { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will list the files." }] }
  const messages = await forwardedMessages([user, text, call("call_x1", "ls"), out("call_x1", "README.md")])
  assert.equal(
    roles(messages),
    "user > assistant(call_x1) > tool",
    `text and call came from one model turn. Got: ${roles(messages)}`,
  )
  assert.equal(messages[1]?.content, "I will list the files.")
})

})
