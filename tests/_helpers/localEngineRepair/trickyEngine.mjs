// REV-R15 reviewer stand-in engine (raw TCP, NOT product code): answers /health like the repo's instrumented engine,
// and answers chat POSTs with HTTP/1.1 framings chosen by a MODE_<name> directive in the prompt, to exercise the
// host's new hand-written client (engine-host src/cancellable_stream.rs) through the real control -> host chain.
import net from "node:net"
import fs from "node:fs"

const argv = process.argv.slice(2)
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const port = Number(arg("--port"))
const eventsFile = arg("--events-file")
const log = (event) => { if (eventsFile) fs.appendFileSync(eventsFile, JSON.stringify({ ...event, t: Date.now() }) + "\n") }

const frames = ["alpha ", "beta ", "gamma "].map((t) => `data: {"choices":[{"delta":{"content":"${t}"}}]}\n\n`).concat(["data: [DONE]\n\n"])
const sseBody = frames.join("")
const overflow = JSON.stringify({ error: { code: 400, message: "the request exceeds the available context size, try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 5000, n_ctx: 4096 } })

function chunked(parts, ext = "", hex = (n) => n.toString(16)) {
  return parts.map((p) => `${hex(Buffer.byteLength(p))}${ext}\r\n${p}\r\n`).join("")
}

function respond(socket, mode) {
  const sseHead = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n"
  const write = (s) => socket.write(s)
  switch (mode) {
    case "ext": write(sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(frames, ";foo=bar") + "0\r\n\r\n"); socket.end(); return
    case "extbws": write(sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(frames, " ;foo=bar") + "0\r\n\r\n"); socket.end(); return
    case "upper": write(sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(frames, "", (n) => n.toString(16).toUpperCase().padStart(6, "0")) + "0\r\n\r\n"); socket.end(); return
    case "trailers": write(sseHead + "Transfer-Encoding: chunked\r\nTrailer: X-Checksum\r\n\r\n" + chunked(frames) + "0\r\nX-Checksum: abc\r\nX-Other: 1\r\n\r\n"); socket.end(); return
    case "split": {
      // every frame split across two chunks, and the chunk stream written one byte per tick
      const parts = frames.flatMap((f) => [f.slice(0, 7), f.slice(7)])
      const bytes = Buffer.from(sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(parts) + "0\r\n\r\n")
      let i = 0
      const tick = () => { if (i >= bytes.length) { socket.end(); return } socket.write(bytes.subarray(i, i + 1)); i += 1; setImmediate(tick) }
      tick(); return
    }
    case "cl": {
      const body = Buffer.from(sseBody)
      write(sseHead + `Content-Length: ${body.length}\r\n\r\n`)
      socket.write(body.subarray(0, 40)); setTimeout(() => { socket.write(body.subarray(40)); }, 200)
      return // connection left open after the exact length
    }
    case "eof": write(sseHead + "Connection: close\r\n\r\n" + sseBody); socket.end(); return
    case "info100": write("HTTP/1.1 100 Continue\r\n\r\n" + sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(frames) + "0\r\n\r\n"); socket.end(); return
    case "err400chunked": write("HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n" + chunked([overflow.slice(0, 50), overflow.slice(50)]) + "0\r\n\r\n"); socket.end(); return
    case "err400cl": write(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(overflow)}\r\n\r\n${overflow}`); return
    default: write(sseHead + "Transfer-Encoding: chunked\r\n\r\n" + chunked(frames) + "0\r\n\r\n"); socket.end(); return
  }
}

const server = net.createServer((socket) => {
  let buf = Buffer.alloc(0)
  socket.on("error", () => {})
  socket.on("data", (d) => {
    buf = Buffer.concat([buf, d])
    for (;;) {
      const end = buf.indexOf("\r\n\r\n")
      if (end < 0) return
      const head = buf.subarray(0, end).toString("latin1")
      const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0)
      if (buf.length < end + 4 + length) return
      const body = buf.subarray(end + 4, end + 4 + length).toString("utf8")
      buf = buf.subarray(end + 4 + length)
      const [requestLine] = head.split("\r\n")
      if (requestLine.startsWith("GET /health")) {
        const json = JSON.stringify({ ok: true, pid: process.pid, port, engineName: "fake-engine" })
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`)
        continue
      }
      const mode = /MODE_([a-z0-9]+)/.exec(body)?.[1] ?? "plain"
      log({ event: "request", mode, line: requestLine, head: head.split("\r\n").slice(1) })
      respond(socket, mode)
      return
    }
  })
})
server.listen(port, "127.0.0.1", () => { console.log(`READY ${port}`) })
