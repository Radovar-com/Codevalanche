// Instrumented stand-in for llama-server, used ONLY by the L10A hunt tests.
// It speaks just enough of the OpenAI-compatible wire for codevalanche-engine-host to supervise it, and it
// records (as JSON lines) when each generation request arrives and when ITS CONNECTION IS CLOSED by the host,
// which is the observable a real llama-server uses to abort a generation.
//
// Directives inside the prompt text:
//   PREFILL_MS_<n>   silence (after an SSE comment) between headers and the first token, like a long prefill
//   TOKENS_<n>       number of "tok" deltas to stream (default 3)
import http from "node:http"
import fs from "node:fs"

const argv = process.argv.slice(2)
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const port = Number(arg("--port"))
const eventsFile = arg("--events-file") ?? process.env.L10A_BACKING_EVENTS
const log = (event) => { if (eventsFile) fs.appendFileSync(eventsFile, JSON.stringify({ ...event, t: Date.now() }) + "\n") }
const directive = (body, marker) => {
  const i = body.indexOf(marker)
  if (i < 0) return null
  const m = /^\d+/.exec(body.slice(i + marker.length))
  return m ? Number(m[0]) : null
}
let seq = 0

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, pid: process.pid, port, engineName: "fake-engine" }))
    return
  }
  if (req.method !== "POST" || !/\/(api\/chat|v1\/chat\/completions)$/.test(req.url)) { res.writeHead(404); res.end(); return }
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8")
    const id = ++seq
    const wantsStream = body.includes('"stream":true')
    const prefillMs = directive(body, "PREFILL_MS_") ?? 0
    const tokens = directive(body, "TOKENS_") ?? 3
    log({ event: "request", id, prefillMs, tokens, stream: wantsStream })
    let closed = false
    req.socket.on("close", () => { closed = true; log({ event: "connection-closed", id, completed: res.writableFinished === true }) })
    if (!wantsStream) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "tok ".repeat(tokens).trim() } }], usage: { prompt_tokens: 10, completion_tokens: tokens, total_tokens: 10 + tokens } }))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" })
    res.write(": prefill\n\n")
    setTimeout(() => {
      if (closed) { log({ event: "generation-skipped-peer-gone", id }); return }
      let i = 0
      const pump = () => {
        if (closed) { log({ event: "generation-aborted", id, at: i }); return }
        if (i >= tokens) { res.write("data: [DONE]\n\n"); res.end(); log({ event: "generation-finished", id }); return }
        res.write(`data: {"choices":[{"delta":{"content":"tok${i} "}}]}\n\n`)
        i += 1
        setTimeout(pump, 20)
      }
      pump()
    }, prefillMs)
  })
})
server.listen(port, "127.0.0.1", () => { console.log(`READY ${port}`) })
