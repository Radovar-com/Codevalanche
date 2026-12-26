// Scripted stand-in for llama-server (OpenAI chat dialect), used ONLY by the L10B hunt tests.
//
// The product's real path is: harness -> engine-control facade (/v1/responses | /v1/messages) -> engine-host
// (/v1/chat/completions, llama dialect) -> llama-server. This process takes the llama-server position, so the REAL
// control plane + REAL host run unmodified and only the model is scripted.
//
// Started by scripted-llama-server.exe, the engine the host starts, which holds the port and names L10B_FAKE_DIR. Contract with the tests:
//   <dir>/scenarios.json      { "<name>": { rounds: [ <response spec>, ... ] } }   (re-read on every request)
//   <dir>/bodies.jsonl        every generation request body the host forwarded (one JSON per line)
//   <dir>/events.jsonl        {event:"request"|"closed"|"finished"|"aborted"|"exit", id, t, ...}
//
// Which scenario answers a request: the LAST "L10B_SCENARIO:<name>" marker found in the conversation text
// (user turns and tool results), else "default". Which round: the number of role:"tool" messages after the last
// role:"user" message (0 for the first request of a turn, 1 after one tool result, ...); the last round repeats.
//
// A response spec: { status?:number, body?:object|string, headers?:object, steps?:Step[], plain?:boolean }
//   status != 200 or body present and no steps -> plain HTTP answer (JSON.stringify(body) unless string)
//   steps -> SSE answer, executed in order:
//     {wait:ms} {data:obj|string} {raw:string} {rawHex:string} {comment:string} {done:true}
//     {end:true} (close cleanly) {destroy:true} (kill the socket, no chunked terminator) {exit:code} (die like a crash) {hang:true}
//     {chunk:{delta:{...},finish_reason?:..., usage?:..., timings?:...}}  -> a well-formed chat.completion.chunk
import http from "node:http"
import fs from "node:fs"
import path from "node:path"

const argv = process.argv.slice(2)
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const port = Number(arg("--port"))
const dir = process.env.L10B_FAKE_DIR
if (!dir) { console.error("L10B_FAKE_DIR missing"); process.exit(2) }
const apiKey = process.env.LLAMA_API_KEY ?? ""
const log = (file, obj) => { try { fs.appendFileSync(path.join(dir, file), JSON.stringify({ ...obj, t: Date.now() }) + "\n") } catch {} }
fs.writeFileSync(path.join(dir, "fake.pid"), String(process.pid))
log("events.jsonl", { event: "boot", pid: process.pid, argv: argv.slice(0, 40), keyPresent: apiKey.length > 0 })

// b10453 startup diagnostics (round 2, A1). The host OBSERVES the launched window, batch, KV format and offload in
// llama-server's own stderr and refuses a start whose facts are missing or disagree with the admitted plan. The
// stand-in reports what its argv asked for, in the line shapes llama.cpp b10453 prints, before it listens.
{
  const count = (name) => { const value = Number(arg(name)); return Number.isSafeInteger(value) && value >= 0 ? value : undefined }
  const ctx = count("--ctx-size"), batch = count("--batch-size"), layers = count("--n-gpu-layers")
  const k = arg("--cache-type-k"), v = arg("--cache-type-v")
  const lines = []
  if (layers !== undefined) lines.push(`load_tensors: offloaded ${layers}/${layers} layers to GPU`)
  if (ctx !== undefined) lines.push(`llama_context: n_ctx_seq             = ${ctx}`)
  if (batch !== undefined) lines.push(`llama_context: n_batch               = ${batch}`)
  if (k && v) lines.push(`llama_kv_cache: size =    1.00 MiB, K (${k}):    0.50 MiB, V (${v}):    0.50 MiB`)
  if (ctx !== undefined) lines.push(`srv          init: initializing, n_slots = 1, n_ctx_slot = ${ctx}, kv_unified = 'false'`)
  if (lines.length > 0) process.stderr.write(`${lines.join("\n")}\n`)
}

let seq = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function loadScenarios() {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "scenarios.json"), "utf8")) } catch { return {} }
}
function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("")
  return ""
}
function pickScenario(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  let name = "default"
  for (const m of messages) {
    const t = textOf(m?.content)
    for (const hit of t.matchAll(/L10B_SCENARIO:([A-Za-z0-9_.-]+)/g)) name = hit[1]
  }
  let lastUser = -1
  messages.forEach((m, i) => { if (m?.role === "user") lastUser = i })
  const round = messages.slice(lastUser + 1).filter((m) => m?.role === "tool").length
  return { name, round }
}
function chunkOf(spec, model) {
  const c = { id: "chatcmpl-l10b", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: model ?? "l10b-fake",
    choices: spec.noChoices ? [] : [{ index: 0, delta: spec.delta ?? {}, finish_reason: spec.finish_reason ?? null }] }
  if (spec.usage) c.usage = spec.usage
  if (spec.timings) c.timings = spec.timings
  return c
}

const scenarioRequestCounts = new Map()
const server = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/health" || req.url === "/v1/health")) {
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return
  }
  if (req.method === "GET" && req.url.startsWith("/props")) {
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 }, total_slots: 1 })); return
  }
  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ object: "list", data: [{ id: "l10b-fake", object: "model" }] })); return
  }
  if (req.method !== "POST" || !/\/v1\/chat\/completions$/.test(req.url)) { res.writeHead(404); res.end(); return }
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", async () => {
    const authHeader = req.headers.authorization ?? ""
    if (apiKey && authHeader !== `Bearer ${apiKey}`) {
      res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: 401, message: "Invalid API Key", type: "authentication_error" } })); return
    }
    const raw = Buffer.concat(chunks).toString("utf8")
    let body; try { body = JSON.parse(raw) } catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: 400, message: "bad json", type: "invalid_request_error" } })); return }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      // the host's credential probe sends {} with the right key: answer like llama-server does (400, not 401)
      res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: 400, message: "'messages' is required", type: "invalid_request_error" } })); return
    }
    const id = ++seq
    const { name, round } = pickScenario(body)
    log("bodies.jsonl", { id, scenario: name, round, body })
    log("events.jsonl", { event: "request", id, scenario: name, round, stream: body.stream === true })
    let closed = false
    req.socket.on("close", () => { closed = true; log("events.jsonl", { event: "closed", id, finished: res.writableFinished === true }) })
    const scenarios = loadScenarios()
    const scenario = scenarios[name] ?? scenarios.default ?? { rounds: [{ steps: [{ chunk: { delta: { content: "ok" } } }, { chunk: { delta: {}, finish_reason: "stop" } }, { done: true }] }] }
    // llama-server + Qwen3.8/Gemma 4 templates answer HTTP 500 when a history tool call has non-JSON-object arguments (verified: probes/badArguments.mjs)
    if (scenario.rejectInvalidToolArguments) {
      for (const m of body.messages) for (const c of m.tool_calls ?? []) {
        const a = c.function?.arguments; let bad = false
        if (typeof a === "string") { try { const v = JSON.parse(a); bad = typeof v !== "object" || v === null || Array.isArray(v) } catch { bad = true } }
        if (bad) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: 500, message: "Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] parse error", type: "server_error" } })); return }
      }
    }
    // size-dependent refusal (a real window): when the rendered conversation is larger than overflowAboveChars, answer like llama-server does
    if (scenario.overflowAboveChars && JSON.stringify(body.messages).length + JSON.stringify(body.tools ?? []).length > scenario.overflowAboveChars) {
      const need = Math.ceil((JSON.stringify(body.messages).length + JSON.stringify(body.tools ?? []).length) / 4), have = Math.floor(scenario.overflowAboveChars / 4)
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { code: 400, message: `request (${need} tokens) exceeds the available context size (${have} tokens), try increasing it`, type: "exceed_context_size_error", n_prompt_tokens: need, n_ctx: have } })); return
    }
    const requestRound = scenarioRequestCounts.get(name) ?? 0
    scenarioRequestCounts.set(name, requestRound + 1)
    const spec = scenario.rounds[Math.min(scenario.roundByRequest ? requestRound : round, scenario.rounds.length - 1)]
    if (spec.delayMs) await sleep(spec.delayMs)
    if (!spec.steps || spec.status && spec.status !== 200) {
      res.writeHead(spec.status ?? 200, { "content-type": "application/json", ...(spec.headers ?? {}) })
      res.end(typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body ?? {})); return
    }
    if (body.stream !== true) {
      // buffered shape built from the steps (concatenate content / reasoning / tool calls)
      let content = "", reasoning = "", finish = "stop", usage, timings; const calls = []
      for (const s of spec.steps) {
        const d = s.chunk?.delta ?? {}
        if (typeof d.content === "string") content += d.content
        if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content
        for (const tc of d.tool_calls ?? []) { const i = tc.index ?? 0; calls[i] ??= { id: tc.id, type: "function", function: { name: "", arguments: "" } }
          if (tc.id) calls[i].id = tc.id; if (tc.function?.name) calls[i].function.name = tc.function.name; if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments }
        if (s.chunk?.finish_reason) finish = s.chunk.finish_reason
        if (s.chunk?.usage) usage = s.chunk.usage; if (s.chunk?.timings) timings = s.chunk.timings
      }
      const message = { role: "assistant", content }
      if (reasoning) message.reasoning_content = reasoning
      if (calls.length) message.tool_calls = calls
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "chatcmpl-l10b", object: "chat.completion", model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage: usage ?? { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }, ...(timings ? { timings } : {}) })); return
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...(spec.headers ?? {}) })
    res.flushHeaders() // like llama-server: the 200 and the headers go out as soon as the task is queued; silence follows during prefill
    const write = (s) => { if (!closed && !res.destroyed) res.write(s) }
    for (const step of spec.steps) {
      if (closed) { log("events.jsonl", { event: "aborted", id }); return }
      if (step.wait) await sleep(step.wait)
      else if (step.chunk) write(`data: ${JSON.stringify(chunkOf(step.chunk, body.model))}\n\n`)
      else if (step.data !== undefined) write(`data: ${typeof step.data === "string" ? step.data : JSON.stringify(step.data)}\n\n`)
      else if (step.raw !== undefined) write(step.raw)
      else if (step.rawHex !== undefined) write(Buffer.from(step.rawHex, "hex"))
      else if (step.comment !== undefined) write(`: ${step.comment}\n\n`)
      else if (step.done) write("data: [DONE]\n\n")
      else if (step.end) { res.end(); log("events.jsonl", { event: "finished", id }); return }
      else if (step.destroy) { log("events.jsonl", { event: "destroyed", id }); req.socket.destroy(); return }
      else if (step.exit !== undefined) { log("events.jsonl", { event: "exit", id, code: step.exit }); process.exit(step.exit) }
      else if (step.hang) { await new Promise(() => {}) }
    }
    res.end(); log("events.jsonl", { event: "finished", id })
  })
})
// optional slow model load: <dir>/boot-delay-ms (read at boot) delays the listening socket, like a big GGUF being mapped.
// Never less than 150 ms: the host reads the startup diagnostics on its own thread and seals them at readiness.
let bootDelay = 0; try { bootDelay = Number(fs.readFileSync(path.join(dir, "boot-delay-ms"), "utf8")) || 0 } catch {}
setTimeout(() => server.listen(port, "127.0.0.1", () => { log("events.jsonl", { event: "listening", port, bootDelay }) }), Math.max(bootDelay, 150))
