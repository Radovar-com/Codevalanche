const http = require("node:http")
const port = Number(process.argv[2])
const marker = process.argv[3]
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^PLAYLIST_SERVER_T\d{3}$/.test(marker ?? "")) {
  throw new Error("Expected the frozen playlist port and marker")
}
http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
  response.end(`<!doctype html><html><head><title>Playlist server</title></head><body>${marker}</body></html>`)
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/`))
