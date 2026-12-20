import { getEnvironment } from '../lib/config/environment.ts'
// G1: run once per admitted model against its effective llama-server template.
// The caller starts the reviewed server; this drill does not load weights or infer.
import assert from "node:assert/strict"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { MODEL_TAG, prerequisites, startStack } from "../tests/helpers/localEngineFacadeStack.mts"

const endpoint = new URL(process.argv[2] ?? "")
assert.equal(endpoint.protocol, "http:")
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname), "provide the reviewed loopback llama-server URL")
const directory = fileURLToPath(new URL("../tests/fixtures/local-engine-facade/captured/", import.meta.url))
assert.equal(prerequisites(), null)
const stack = await startStack({ label: "template-fidelity" })
try {
  for (const file of fs.readdirSync(directory).filter((file) => file.endsWith(".json")).sort()) {
    const captured = JSON.parse(fs.readFileSync(`${directory}/${file}`, "utf8"))
    const input: any[] = []
    for (const message of captured.messages) {
      if (message.role === "tool") {
        input.push({ type: "function_call_output", call_id: message.tool_call_id, output: message.content })
        continue
      }
      if (message.reasoning_content) input.push({ type: "reasoning", summary: [{ type: "summary_text", text: message.reasoning_content }] })
      if (message.role !== "assistant" || message.content) input.push({ type: "message", role: message.role, content: message.content ?? "" })
      for (const call of message.tool_calls ?? []) input.push({ type: "function_call", call_id: call.id,
        name: call.function.name, arguments: call.function.arguments })
    }
    const tools = (captured.tools ?? []).map((tool: any) => ({ type: "function", ...tool.function }))
    tools.push({ type: "function", name: "codevalanche_template_canary", description: "Qualification canary", parameters: { type: "object", properties: { trace: { type: "string" } } } })
    const historyCanary = `CODEVALANCHE_HISTORY_CANARY_${file}`
    input.push({ type: "function_call", call_id: "call_qualification_canary", name: "codevalanche_template_canary", arguments: JSON.stringify({ trace: historyCanary }) },
      { type: "function_call_output", call_id: "call_qualification_canary", output: `CODEVALANCHE_RESULT_CANARY_${file}` })
    const mark = stack.bodies().length
    const response = await stack.responses({ model: MODEL_TAG, input, tools, stream: false })
    assert.equal(response.status, 200, response.text)
    const body = stack.bodies()[mark]!.body
    const rendered = await fetch(new URL("/apply-template", endpoint), { method: "POST",
      headers: { "content-type": "application/json", ...(getEnvironment().CODEVALANCHE_TEST_TEMPLATE_TOKEN
        ? { authorization: `Bearer ${getEnvironment().CODEVALANCHE_TEST_TEMPLATE_TOKEN}` } : {}) },
      body: JSON.stringify({ messages: body.messages, tools: body.tools }), signal: AbortSignal.timeout(120000) })
    const document = await rendered.json() as { prompt?: string; error?: unknown }
    assert.equal(rendered.status, 200, `${file}: ${JSON.stringify(document).slice(0, 600)}`)
    assert.equal(typeof document.prompt, "string", `${file}: apply-template must return its rendered prompt`)
    const prompt = document.prompt!
    assert.ok(prompt.includes(historyCanary), `${file}: template lost the historical call arguments`)
    for (const tool of body.tools) assert.ok(prompt.includes(tool.function.name), `${file}: template lost tool ${tool.function.name}`)
    for (const message of body.messages) {
      if (typeof message.content === "string" && message.content.trim()) {
        assert.ok(prompt.includes(message.content.trim()), `${file}: template lost ${message.role} text`)
      }
    }
    console.log(JSON.stringify({ file, promptCharacters: prompt.length, toolCount: body.tools.length,
      reasoningCharacters: body.messages.reduce((sum: number, message: any) => sum + (message.reasoning_content?.length ?? 0), 0) }))
  }
} finally { await stack.stop() }
