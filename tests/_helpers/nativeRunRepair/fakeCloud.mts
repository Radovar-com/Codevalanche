// L0 (bug-hunt 20261001): a FAKE CLOUD BACKEND for the REAL harnesses. It implements the minimum of the public
// Responses API (Codex) and Messages API (Claude Code) and answers with SCRIPTED SSE flows, so the real
// `codex.exe` / `claude.exe` produce their REAL protocol events without any quota or account.
// Loopback only, ephemeral port. Every request is recorded (path, headers, parsed body, arrival time).
import http from "node:http"
import type { AddressInfo } from "node:net"

export type SseStep =
  | { event?: string; data: unknown }
  | { raw: string }
  | { waitMs: number }

export type CloudReply =
  | { status: number; json: unknown; headers?: Record<string, string> }
  | { sse: SseStep[]; end?: "clean" | "destroy" }

export type RecordedRequest = { n: number; path: string; headers: http.IncomingHttpHeaders; body: any; rawBytes: number; t: number }

export type FakeCloud = {
  port: number
  base: string
  requests: RecordedRequest[]
  setHandler(handler: (req: RecordedRequest) => CloudReply): void
  close(): Promise<void>
}

export async function startFakeCloud(handler: (req: RecordedRequest) => CloudReply): Promise<FakeCloud> {
  let current = handler
  const requests: RecordedRequest[] = []
  let n = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", async () => {
      const raw = Buffer.concat(chunks)
      let body: any
      try { body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined } catch { body = undefined }
      const recorded: RecordedRequest = { n: ++n, path: req.url ?? "", headers: req.headers, body, rawBytes: raw.length, t: Date.now() }
      requests.push(recorded)
      const isApi = /\/(responses|messages)(\?|$)/u.test(recorded.path)
      if (!isApi) {
        // model catalogs, telemetry, health probes: an empty, valid answer so the harness never waits on them.
        res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "not found", type: "not_found" } })); return
      }
      const reply = current(recorded)
      if ("json" in reply) {
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) })
        res.end(JSON.stringify(reply.json)); return
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      for (const step of reply.sse) {
        if ("waitMs" in step) { await new Promise((r) => setTimeout(r, step.waitMs)); continue }
        if ("raw" in step) { res.write(step.raw); continue }
        res.write(`${step.event ? `event: ${step.event}\n` : ""}data: ${JSON.stringify(step.data)}\n\n`)
      }
      if (reply.end === "destroy") req.socket.destroy(); else res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    port, base: `http://127.0.0.1:${port}`, requests,
    setHandler(next) { current = next },
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.() }),
  }
}

// ───────────────────────── Responses API (Codex) ─────────────────────────

let seqCounter = 0
const ev = (type: string, data: Record<string, unknown>): SseStep => ({ event: type, data: { type, sequence_number: seqCounter++, ...data } })

export type ResponsesUsage = { input_tokens: number; output_tokens: number; total_tokens?: number; cached?: number; reasoning?: number }

/** One assistant turn of the Responses API, from a list of high level parts. */
export type RPart =
  | { kind: "reasoning"; summary: string[]; textDeltas?: string[] }
  | { kind: "text"; text: string; chunks?: string[] }
  | { kind: "function_call"; name: string; args: unknown; callId?: string; argChunks?: string[] }
  | { kind: "custom_tool_call"; name: string; input: string; callId?: string }
  | { kind: "web_search"; query: string }
  | { kind: "wait"; ms: number }
  | { kind: "raw"; steps: SseStep[] }

export function responsesTurn(parts: RPart[], usage: ResponsesUsage = { input_tokens: 120, output_tokens: 40 }, opts: { responseId?: string; terminal?: "completed" | "none" | "failed"; failedError?: { code: string; message: string } } = {}): CloudReply {
  seqCounter = 0
  const respId = opts.responseId ?? `resp_l0_${Math.random().toString(36).slice(2, 8)}`
  const steps: SseStep[] = []
  const output: any[] = []
  steps.push(ev("response.created", { response: { id: respId, object: "response", status: "in_progress", output: [] } }))
  steps.push(ev("response.in_progress", { response: { id: respId, object: "response", status: "in_progress", output: [] } }))
  let outputIndex = 0
  let n = 0
  for (const part of parts) {
    n += 1
    if (part.kind === "wait") { steps.push({ waitMs: part.ms }); continue }
    if (part.kind === "raw") { steps.push(...part.steps); continue }
    const idx = outputIndex++
    if (part.kind === "reasoning") {
      const id = `rs_${n}`
      steps.push(ev("response.output_item.added", { output_index: idx, item: { id, type: "reasoning", summary: [] } }))
      part.summary.forEach((text, si) => {
        steps.push(ev("response.reasoning_summary_part.added", { item_id: id, output_index: idx, summary_index: si, part: { type: "summary_text", text: "" } }))
        steps.push(ev("response.reasoning_summary_text.delta", { item_id: id, output_index: idx, summary_index: si, delta: text }))
        steps.push(ev("response.reasoning_summary_text.done", { item_id: id, output_index: idx, summary_index: si, text }))
        steps.push(ev("response.reasoning_summary_part.done", { item_id: id, output_index: idx, summary_index: si, part: { type: "summary_text", text } }))
      })
      ;(part.textDeltas ?? []).forEach((delta) => steps.push(ev("response.reasoning_text.delta", { item_id: id, output_index: idx, content_index: 0, delta })))
      const item = { id, type: "reasoning", summary: part.summary.map((text) => ({ type: "summary_text", text })), content: part.textDeltas ? [{ type: "reasoning_text", text: part.textDeltas.join("") }] : undefined }
      steps.push(ev("response.output_item.done", { output_index: idx, item }))
      output.push(item)
    } else if (part.kind === "text") {
      const id = `msg_${n}`
      steps.push(ev("response.output_item.added", { output_index: idx, item: { id, type: "message", status: "in_progress", role: "assistant", content: [] } }))
      steps.push(ev("response.content_part.added", { item_id: id, output_index: idx, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }))
      for (const chunk of part.chunks ?? [part.text]) steps.push(ev("response.output_text.delta", { item_id: id, output_index: idx, content_index: 0, delta: chunk }))
      steps.push(ev("response.output_text.done", { item_id: id, output_index: idx, content_index: 0, text: part.text }))
      steps.push(ev("response.content_part.done", { item_id: id, output_index: idx, content_index: 0, part: { type: "output_text", text: part.text, annotations: [] } }))
      const item = { id, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: part.text, annotations: [] }] }
      steps.push(ev("response.output_item.done", { output_index: idx, item }))
      output.push(item)
    } else if (part.kind === "function_call") {
      const id = `fc_${n}`
      const callId = part.callId ?? `call_l0_${n}`
      const args = typeof part.args === "string" ? part.args : JSON.stringify(part.args)
      steps.push(ev("response.output_item.added", { output_index: idx, item: { id, type: "function_call", status: "in_progress", arguments: "", call_id: callId, name: part.name } }))
      for (const chunk of part.argChunks ?? [args]) steps.push(ev("response.function_call_arguments.delta", { item_id: id, output_index: idx, delta: chunk }))
      steps.push(ev("response.function_call_arguments.done", { item_id: id, output_index: idx, arguments: args }))
      const item = { id, type: "function_call", status: "completed", arguments: args, call_id: callId, name: part.name }
      steps.push(ev("response.output_item.done", { output_index: idx, item }))
      output.push(item)
    } else if (part.kind === "custom_tool_call") {
      const id = `ctc_${n}`
      const callId = part.callId ?? `call_l0_${n}`
      steps.push(ev("response.output_item.added", { output_index: idx, item: { id, type: "custom_tool_call", status: "in_progress", call_id: callId, name: part.name, input: "" } }))
      steps.push(ev("response.custom_tool_call_input.delta", { item_id: id, output_index: idx, delta: part.input }))
      steps.push(ev("response.custom_tool_call_input.done", { item_id: id, output_index: idx, input: part.input }))
      const item = { id, type: "custom_tool_call", status: "completed", call_id: callId, name: part.name, input: part.input }
      steps.push(ev("response.output_item.done", { output_index: idx, item }))
      output.push(item)
    } else if (part.kind === "web_search") {
      const id = `ws_${n}`
      steps.push(ev("response.output_item.added", { output_index: idx, item: { id, type: "web_search_call", status: "in_progress" } }))
      steps.push(ev("response.web_search_call.in_progress", { item_id: id, output_index: idx }))
      steps.push(ev("response.web_search_call.searching", { item_id: id, output_index: idx }))
      steps.push(ev("response.web_search_call.completed", { item_id: id, output_index: idx }))
      const item = { id, type: "web_search_call", status: "completed", action: { type: "search", query: part.query } }
      steps.push(ev("response.output_item.done", { output_index: idx, item }))
      output.push(item)
    }
  }
  const usageBody = {
    input_tokens: usage.input_tokens,
    input_tokens_details: { cached_tokens: usage.cached ?? 0 },
    output_tokens: usage.output_tokens,
    output_tokens_details: { reasoning_tokens: usage.reasoning ?? 0 },
    total_tokens: usage.total_tokens ?? usage.input_tokens + usage.output_tokens,
  }
  const terminal = opts.terminal ?? "completed"
  if (terminal === "completed") steps.push(ev("response.completed", { response: { id: respId, object: "response", status: "completed", output, usage: usageBody } }))
  else if (terminal === "failed") steps.push(ev("response.failed", { response: { id: respId, object: "response", status: "failed", output: [], error: opts.failedError ?? { code: "server_error", message: "scripted failure" } } }))
  return { sse: steps }
}

// ───────────────────────── Messages API (Claude Code) ─────────────────────────

export type MBlock =
  | { kind: "thinking"; text: string; signature?: string }
  | { kind: "text"; text: string; chunks?: string[] }
  | { kind: "tool_use"; name: string; input: unknown; id?: string; chunks?: string[] }

export function messagesTurn(blocks: MBlock[], opts: { stopReason?: "end_turn" | "tool_use" | "max_tokens"; usage?: { input_tokens: number; output_tokens: number }; model?: string; messageId?: string; endWith?: "stop" | "error" } = {}): CloudReply {
  const usage = opts.usage ?? { input_tokens: 150, output_tokens: 30 }
  const steps: SseStep[] = []
  const messageId = opts.messageId ?? `msg_l0_${Math.random().toString(36).slice(2, 8)}`
  const mev = (type: string, data: Record<string, unknown>): SseStep => ({ event: type, data: { type, ...data } })
  steps.push(mev("message_start", { message: { id: messageId, type: "message", role: "assistant", model: opts.model ?? "claude-l0-fake", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }))
  steps.push({ event: "ping", data: { type: "ping" } })
  blocks.forEach((block, index) => {
    if (block.kind === "thinking") {
      steps.push(mev("content_block_start", { index, content_block: { type: "thinking", thinking: "" } }))
      steps.push(mev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: block.text } }))
      steps.push(mev("content_block_delta", { index, delta: { type: "signature_delta", signature: block.signature ?? "sig_l0" } }))
      steps.push(mev("content_block_stop", { index }))
    } else if (block.kind === "text") {
      steps.push(mev("content_block_start", { index, content_block: { type: "text", text: "" } }))
      for (const chunk of block.chunks ?? [block.text]) steps.push(mev("content_block_delta", { index, delta: { type: "text_delta", text: chunk } }))
      steps.push(mev("content_block_stop", { index }))
    } else {
      const id = block.id ?? `toolu_l0_${index}`
      const json = typeof block.input === "string" ? block.input : JSON.stringify(block.input)
      steps.push(mev("content_block_start", { index, content_block: { type: "tool_use", id, name: block.name, input: {} } }))
      for (const chunk of block.chunks ?? [json]) steps.push(mev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: chunk } }))
      steps.push(mev("content_block_stop", { index }))
    }
  })
  if (opts.endWith === "error") {
    steps.push({ event: "error", data: { type: "error", error: { type: "overloaded_error", message: "scripted overload" } } })
    return { sse: steps }
  }
  const stop = opts.stopReason ?? (blocks.some((b) => b.kind === "tool_use") ? "tool_use" : "end_turn")
  steps.push(mev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }))
  steps.push(mev("message_stop", {}))
  return { sse: steps }
}

/** The last user-visible text the harness sent, regardless of API (for assertions on what REACHED the model). */
export function lastUserTexts(body: any): string[] {
  const out: string[] = []
  const input = Array.isArray(body?.input) ? body.input : Array.isArray(body?.messages) ? body.messages : []
  for (const item of input) {
    if (item?.role !== "user") continue
    const content = item.content
    if (typeof content === "string") out.push(content)
    else if (Array.isArray(content)) for (const part of content) if (typeof part?.text === "string") out.push(part.text)
  }
  return out
}
