// The demo of the new tab bar, in a browser, on port 3433 (Maintainer, 2 Nov 2026).
//
//   node scripts/bara-figma-demo.mjs          starts it and stays in front
//   node scripts/bara-figma-demo.mjs stop     stops a demo started elsewhere
//   node scripts/bara-figma-demo.mjs seed     (re)writes the demo projects
//   node scripts/bara-figma-demo.mjs rezolvat <id>  marks a note as resolved
//
// WHAT IT PROTECTS. A dev server reads whatever profile its environment names,
// and one once wrote into the real one (`.env.local` won over launch.json). So
// nothing here trusts the surrounding environment: every root a dev server could
// resolve is pointed at `_demo-bara/` inside this worktree, the home folders
// included, so no account, provider login or installed profile is in reach.
//
// WHY A PROXY IN FRONT OF `next dev`. The "Notează" button has to write a file,
// and the Content-Security-Policy leaves it nothing but its own origin. A route
// in `app/api` would be a route in the product; a small proxy on the same origin
// keeps the note store out of the shipped code altogether. Nothing here is
// imported by the app.
import { spawn, spawnSync, execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const PUBLIC_PORT = 3433
const NEXT_PORT = 3434
const HOST = "127.0.0.1"
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const demoRoot = path.join(repoRoot, "_demo-bara")
const notesRoot = path.join(repoRoot, "_note-bara")
const notesFile = path.join(notesRoot, "note.jsonl")
const pidFile = path.join(demoRoot, "server.pid")
const forward = (value) => value.replaceAll("\\", "/")

// The shell this starts from may carry real tokens; a demo has no use for one.
const SECRET_NAME = /TOKEN|SECRET|API_?KEY|PASSWORD|CREDENTIAL/iu
const inherited = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET_NAME.test(name)))

/**
 * The dev fallback signs sessions with a random key that a code reload replaces,
 * which threw Maintainer onto "Your session has expired". One key for this demo
 * profile, kept in it, and valid nowhere else.
 */
function demoSessionKey() {
  const file = path.join(demoRoot, "session-key")
  try { return fs.readFileSync(file, "utf8").trim() } catch { /* First start. */ }
  const key = crypto.randomBytes(32).toString("hex")
  fs.writeFileSync(file, key, "utf8")
  return key
}

function demoEnvironment() {
  const home = path.join(demoRoot, "home")
  for (const folder of [home, path.join(home, "AppData", "Roaming"), path.join(home, "AppData", "Local"), notesRoot]) {
    fs.mkdirSync(folder, { recursive: true })
  }
  fs.mkdirSync(demoRoot, { recursive: true })
  return {
    ...inherited(),
    CODEVALANCHE_SESSION_SECRET: demoSessionKey(),
    NODE_ENV: "development",
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    CODEVALANCHE_WORKSPACE_ROOT: forward(path.join(demoRoot, "workspaces")),
    CREATOR_WORKSPACE_ROOT: forward(path.join(demoRoot, "workspaces")),
    // The installed app owns engine port 11540 and its model store; neither is ours.
    CODEVALANCHE_MANAGED_ENGINE_PORT: "11933",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: forward(path.join(demoRoot, "user-data")),
    CODEVALANCHE_DEV_REQUIRE_ISOLATION: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    // A browser has no desktop launch token; this process only, never the app.
    CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN: "1",
    CODEVALANCHE_ALLOW_LOCAL_DEV: "1",
    CODEVALANCHE_DEV_SIGNIN: "1",
    // The junctioned node_modules lives in the sibling worktree; see next.config.mjs.
    CODEVALANCHE_TURBOPACK_ROOT_OVERRIDE: forward(path.dirname(path.dirname(repoRoot))),
  }
}

function stop() {
  let pid = null
  try { pid = Number(fs.readFileSync(pidFile, "utf8").trim()) } catch { /* Nothing recorded. */ }
  if (!pid) { console.log("Demo-ul nu rulează."); return }
  // /T by PID, never /IM: other node processes on this machine are not ours.
  const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
  try { fs.unlinkSync(pidFile) } catch { /* Already gone. */ }
  console.log(result.status === 0 ? "Demo-ul s-a oprit." : "Demo-ul nu mai rula.")
}

function seed() {
  const env = demoEnvironment()
  const run = (script, args = []) => execFileSync(process.execPath, ["--experimental-strip-types", script, ...args],
    { cwd: repoRoot, env, stdio: "inherit" })
  run("scripts/bara-figma-demo-seed.mts")
  // It writes a new standalone task on every run, so it runs once per profile.
  const annotated = path.join(demoRoot, "annotation-seeded")
  if (!fs.existsSync(annotated)) {
    run("scripts/codevalanche-ui-annotation-seed.mts", ["--reset"])
    fs.writeFileSync(annotated, "", "utf8")
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > 16_384) { reject(new Error("too_large")); request.destroy(); return }
      chunks.push(chunk)
    })
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

const answer = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}

const readNotes = () => {
  try {
    return fs.readFileSync(notesFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  } catch { return [] }
}

/** One line per note. "Resolved" is a later line with the same id (`rezolvat <id>`), so nothing is ever rewritten. */
async function handleNotes(request, response) {
  if (request.method === "GET") return answer(response, 200, { ok: true, notes: readNotes() })
  if (request.method !== "POST") return answer(response, 405, { ok: false })
  try {
    const note = JSON.parse(await readBody(request))
    if (typeof note?.note !== "string" || !note.note.trim()) return answer(response, 400, { ok: false })
    const line = {
      id: `nota_${Date.now().toString(36)}`,
      at: new Date().toISOString(),
      url: String(note.url ?? ""),
      selector: String(note.selector ?? ""),
      text: String(note.text ?? "").slice(0, 400),
      rect: note.rect ?? null,
      note: note.note.trim(),
      resolved: false,
    }
    fs.appendFileSync(notesFile, `${JSON.stringify(line)}\n`, "utf8")
    return answer(response, 200, { ok: true, id: line.id })
  } catch {
    return answer(response, 400, { ok: false })
  }
}

/**
 * The demo user, signed in by the proxy rather than by the browser: every request
 * reaches the app with a current session whatever the browser holds, so a reload,
 * a restart or an old cookie can never show a login page on this server.
 */
const SESSION_REFRESH_MS = 60 * 60 * 1000
let demoSession = null
let demoSessionAt = 0
let demoSessionRead = null

function mintDemoSession() {
  demoSessionRead ??= new Promise((resolve) => {
    const request = http.get({ host: HOST, port: NEXT_PORT, path: "/api/codevalanche/auth/dev-signin?next=/studio" }, (reply) => {
      reply.resume()
      const cookie = (reply.headers["set-cookie"] ?? []).map((value) => value.split(";")[0]).find((value) => value.startsWith("codevalanche_session="))
      if (cookie) { demoSession = cookie; demoSessionAt = Date.now() }
      resolve()
    })
    request.on("error", () => resolve())
  }).finally(() => { demoSessionRead = null })
  return demoSessionRead
}

async function ensureDemoSession() {
  if (!demoSession || Date.now() - demoSessionAt > SESSION_REFRESH_MS) await mintDemoSession()
}

function withDemoSession(cookieHeader) {
  const others = (cookieHeader ?? "").split(/;\s*/u).filter((value) => value && !value.startsWith("codevalanche_session="))
  return (demoSession ? [...others, demoSession] : others).join("; ")
}

function startProxy() {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}:${PUBLIC_PORT}`)
    if (url.pathname === "/__bara-note") { void handleNotes(request, response); return }
    // The one address to remember: it opens the bar with the demo statuses.
    if (url.pathname === "/") {
      response.writeHead(302, { location: "/studio?bara=noua&bara-stari=demo" })
      response.end()
      return
    }
    await ensureDemoSession()
    const headers = { ...request.headers, cookie: withDemoSession(request.headers.cookie) }
    const upstream = http.request({ host: HOST, port: NEXT_PORT, method: request.method, path: request.url, headers },
      (answerFromNext) => {
        // A session the app refused is replaced before the next request.
        if (answerFromNext.statusCode === 401) demoSessionAt = 0
        // Next answers with its own address; the browser has to stay on this one.
        const replyHeaders = { ...answerFromNext.headers }
        if (replyHeaders.location) replyHeaders.location = replyHeaders.location.replace(new RegExp(`^https?://[^/]+:${NEXT_PORT}`, "u"), "")
        response.writeHead(answerFromNext.statusCode ?? 502, replyHeaders)
        answerFromNext.pipe(response)
      })
    upstream.on("error", () => {
      if (response.headersSent) { response.destroy(); return }
      response.writeHead(503, { "content-type": "text/plain; charset=utf-8" })
      response.end("Aplicația încă pornește. Reîncarcă pagina în câteva secunde.")
    })
    request.pipe(upstream)
  })
  // Hot reload runs over a websocket; it travels as raw bytes.
  server.on("upgrade", (request, socket, head) => {
    const upstream = net.connect(NEXT_PORT, HOST, () => {
      const lines = Object.entries(request.headers).map(([key, value]) => `${key}: ${value}`).join("\r\n")
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${lines}\r\n\r\n`)
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on("error", () => socket.destroy())
    socket.on("error", () => upstream.destroy())
  })
  server.listen(PUBLIC_PORT, HOST, () => {
    console.log(`Deschide în browser: http://${HOST}:${PUBLIC_PORT}/`)
  })
  return server
}

function start() {
  const env = demoEnvironment()
  if (!fs.existsSync(path.join(demoRoot, "workspaces"))) seed()
  fs.writeFileSync(pidFile, String(process.pid), "utf8")
  execFileSync(process.execPath, ["scripts/stage-chat-pdf-assets.mjs"], { cwd: repoRoot, env, stdio: "inherit" })
  const next = spawn(process.execPath, ["scripts/codevalanche-dev.mjs", "-p", String(NEXT_PORT), "-H", HOST],
    { cwd: repoRoot, env, stdio: "inherit" })
  const server = startProxy()
  const shutdown = () => {
    server.close()
    if (next.pid) spawnSync("taskkill", ["/PID", String(next.pid), "/T", "/F"], { stdio: "ignore" })
    try { fs.unlinkSync(pidFile) } catch { /* Already gone. */ }
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  next.on("exit", (code) => {
    try { fs.unlinkSync(pidFile) } catch { /* Already gone. */ }
    process.exit(code ?? 0)
  })
}

function resolveNote(id) {
  if (!readNotes().some((note) => note.id === id)) { console.log("Nu există nota."); return }
  fs.appendFileSync(notesFile, `${JSON.stringify({ id, at: new Date().toISOString(), resolved: true })}\n`, "utf8")
}

const command = process.argv[2]
if (command === "stop") stop()
else if (command === "rezolvat") resolveNote(process.argv[3])
else if (command === "seed") seed()
else start()
