// The MCP servers the private broker is tested against (L2), the same for
// the incumbent's `node broker.cjs` (scripts/fn3/mcp-broker-oracle.mts) and
// the bridge's broker mode (codevalanche-claude-permission-bridge tests).
// Every secret it sees is synthetic.
//
//   node mcp-broker-fake.mjs stdio
//   node mcp-broker-fake.mjs http <log-file>   (prints its port, then serves)
import fs from "node:fs"
import http from "node:http"

const tools = { "2": "two", tools: [
  { name: "t", description: "reads", inputSchema: { type: "object" } },
  { inputSchema: {}, name: "u", _meta: { a: 1 } },
  { name: "v", inputSchema: [], description: "", _meta: "ab" },
], "1": "one" }

if (process.argv[2] === "stdio") {
  let buffer = ""
  const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n")
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      switch (message.method) {
        case "tools/list": reply({ id: message.id, result: tools, jsonrpc: "2.0" }); break
        case "echo": process.stdout.write(`{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":{"raw":[1.0,1e21,1.5e-7,-0.0,123456789012345678901234,{"b":1,"10":2,"9":3}],"params":${JSON.stringify(message.params ?? null)}}}\n`); break
        case "env": reply({ jsonrpc: "2.0", id: message.id, result: { names: Object.keys(process.env).filter((k) => !k.startsWith("__CF")).sort(), token: process.env.FAKE_TOKEN ?? null } }); break
        case "invalid-tools": reply({ jsonrpc: "2.0", id: message.id, result: { tools: { not: "a list" } } }); break
        case "not-jsonrpc": reply({ id: message.id, result: {} }); break
        case "stderr": process.stderr.write("x".repeat(300 * 1024)); break
        case "notify": reply({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } }); break
        case "exit": process.exit(3)
        default: if (message.id !== undefined && message.method) reply({ jsonrpc: "2.0", id: message.id, result: {} })
      }
    }
  })
} else if (process.argv[2] === "http") {
  const log = process.argv[3]
  let stream = null
  let legacy = null
  const record = (req, body) => fs.appendFileSync(log, JSON.stringify({
    method: req.method, url: req.url,
    headers: Object.fromEntries(["accept", "content-type", "mcp-session-id", "authorization", "x-team", "last-event-id", "user-agent"].filter((h) => req.headers[h] !== undefined).map((h) => [h, req.headers[h]])),
    body: body ? JSON.parse(body) : null,
  }) + "\n")
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => { body += c })
    req.on("end", () => {
      record(req, body)
      const message = body ? JSON.parse(body) : null
      // The legacy SSE transport: `/legacy` 404s initialize, then serves an
      // event stream announcing `/legacy/messages` and answering through it.
      if (req.url.startsWith("/legacy")) {
        if (req.method === "POST" && req.url === "/legacy") { res.writeHead(404).end("no"); return }
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.write("event: endpoint\ndata: /legacy/messages?s=1\n\n")
          legacy = res
          return
        }
        res.writeHead(202).end()
        if (message?.id !== undefined) legacy?.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: message.method === "tools/list" ? tools : { via: "sse" } })}\n\n`)
        return
      }
      if (req.url === "/redirect") { res.writeHead(307, { location: "/mcp" }).end(); return }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(": hello\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n")
        stream = res
        return
      }
      switch (message?.method) {
        case "initialize":
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-fixture" })
          res.end(JSON.stringify({ result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } }, id: message.id, jsonrpc: "2.0" }))
          return
        case "notifications/initialized": res.writeHead(202).end(); return
        case "tools/list":
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.end(`id: e1\nretry: 50\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1, _meta: { z: 1 } } })}\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: tools })}\r\n\r\n`)
          return
        case "echo":
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
          res.end(`[{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":{"n":1.0,"big":1e21,"x":{"b":1,"10":2}}}]`)
          return
        case "invalid":
          res.writeHead(200, { "content-type": "application/json" })
          res.end(`{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":[]}`)
          return
        case "down": res.writeHead(500).end("down"); return
        case "plain": res.writeHead(200, { "content-type": "text/plain" }).end("hi"); return
        default:
          if (message?.id === undefined) { res.writeHead(202).end(); return }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }))
      }
    })
  })
  server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`))
}
