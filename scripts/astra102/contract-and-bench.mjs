/**
 * Astra 102, steps 2–3: the same contract cases against the Next standalone
 * server and the Rust prototype, then startup, memory and latency of both.
 *
 *   Supply a local prototype binary to run this optional benchmark.
 *   node scripts/astra102/contract-and-bench.mjs [server-root] [prototype-binary] [out.json]
 *
 * A case passes when status, content type and body agree after masking the
 * fields that are a clock reading (timestamp, updatedAt). Exit code 1 on any
 * contract difference.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

export function sessionCookie(secret, claims) {
  const payload = Buffer.from(JSON.stringify({ claims, jti: randomBytes(16).toString("hex"), issuedAtMs: Date.now() })).toString("base64url")
  return payload + "." + createHmac("sha256", secret).update(payload).digest("base64url")
}

/** The standalone server sits at `.next/standalone[/<path from the tracing root>]/server.js`. */
export function findStandaloneRoot(start = path.resolve(".next/standalone")) {
  if (existsSync(path.join(start, "server.js"))) return start
  const relative = path.relative(process.env.CODEVALANCHE_TURBOPACK_ROOT_OVERRIDE || process.cwd(), process.cwd())
  return path.join(start, relative)
}

/** Response shape compared across implementations; clock fields masked. */
export function comparable(status, contentType, text) {
  let body = text
  if (contentType.includes("json")) {
    body = JSON.parse(text, (key, value) => (key === "timestamp" || key === "updatedAt") && typeof value === "string" ? "<clock>" : value)
  }
  return { status, type: contentType.split(";")[0].trim(), body }
}

async function startAndWait(command, args, options, readyUrl) {
  const started = performance.now()
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""
  child.stdout.on("data", chunk => { log += chunk }); child.stderr.on("data", chunk => { log += chunk })
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(readyUrl, { signal: AbortSignal.timeout(2000) })).status < 500) break } catch {}
    if (attempt > 2000 || child.exitCode !== null) throw Error("did not start: " + log.slice(-2000))
    await wait(5)
  }
  return { child, readyMs: Math.round(performance.now() - started), log: () => log }
}

async function rssMb(pid) {
  const status = await readFile(`/proc/${pid}/status`, "utf8")
  return Number((Number(status.match(/^VmRSS:\s+(\d+)/m)[1]) / 1024).toFixed(1))
}

async function latency(url, headers, count) {
  const times = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    const response = await fetch(url, { headers })
    await response.arrayBuffer()
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const at = q => Number(times[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(3))
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

if (process.argv[1] === import.meta.filename) {
  const [serverRoot = findStandaloneRoot(), prototype, output = ".next/astra102/contract-and-bench.json"] = process.argv.slice(2)
  assert.ok(serverRoot && prototype, "usage: contract-and-bench.mjs <server-root> <prototype-binary> [out.json]")
  const profile = await mkdtemp(path.join(os.tmpdir(), "astra102-"))
  const secret = randomBytes(32).toString("hex"), launch = randomBytes(32).toString("hex")
  const notices = path.join(profile, "THIRD-PARTY-NOTICES.txt")
  await writeFile(notices, "Third-party notices\n\nexample-package 1.0.0 MIT\n".repeat(2000))
  const env = {
    ...process.env, NODE_ENV: "production", HOSTNAME: "127.0.0.1", NEXT_TELEMETRY_DISABLED: "1",
    CODEVALANCHE_IDENTITY_ADAPTER: "desktop-cookie", CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, "workspaces"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, "journal"),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1", CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, "audit"),
    // The Next route resolves the notices next to the packaged resources path.
    CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: path.join(profile, "resources"), ASTRA102_NOTICES_PATH: notices,
  }
  await mkdir(path.join(profile, "workspaces"), { recursive: true })
  const nodePort = 41_000 + Math.floor(Math.random() * 1000), rustPort = nodePort + 1000
  const report = { cases: [], startup: {}, memory: {}, latency: {} }
  const servers = []
  try {
    const node = await startAndWait(process.execPath, [path.join(serverRoot, "server.js")], { cwd: serverRoot, env: { ...env, PORT: String(nodePort) } }, `http://127.0.0.1:${nodePort}/api/health`)
    servers.push(node.child)
    const rust = await startAndWait(prototype, [], { env: { ...env, PORT: String(rustPort) } }, `http://127.0.0.1:${rustPort}/api/health`)
    servers.push(rust.child)
    report.startup = { nextServerReadyMs: node.readyMs, prototypeReadyMs: rust.readyMs }

    const owner = { tenantId: "local-dev", userId: "local-user", groups: ["owner"], provider: "local", source: "local-dev", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
    const good = { "x-codevalanche-desktop-launch-token": launch, cookie: `codevalanche_session=${sessionCookie(secret, owner)}` }
    const cases = [
      ["health", "/api/health", {}],
      ["notices, signed in", "/api/codevalanche-desktop/third-party-notices", good],
      ["notices, no session", "/api/codevalanche-desktop/third-party-notices", { "x-codevalanche-desktop-launch-token": launch }],
      ["ui state, nothing stored", "/api/codevalanche/studio-ui-state", good],
      ["ui state, no launch token", "/api/codevalanche/studio-ui-state", { cookie: good.cookie }],
      ["ui state, forged cookie", "/api/codevalanche/studio-ui-state", { ...good, cookie: `codevalanche_session=${sessionCookie("wrong", owner)}` }],
      ["ui state, expired", "/api/codevalanche/studio-ui-state", { ...good, cookie: `codevalanche_session=${sessionCookie(secret, { ...owner, expiresAt: new Date(Date.now() - 1000).toISOString() })}` }],
    ]
    const run = async (port, route, headers) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers })
      return comparable(response.status, response.headers.get("content-type") ?? "", await response.text())
    }
    const check = async (name, route, headers) => {
      const [next, proto] = [await run(nodePort, route, headers), await run(rustPort, route, headers)]
      let same = true
      try { assert.deepEqual(proto, next) } catch { same = false }
      const brief = value => ({ ...value, body: typeof value.body === "string" ? value.body.slice(0, 160) : value.body })
      report.cases.push({ name, same, next: same ? undefined : brief(next), prototype: same ? undefined : brief(proto), status: next.status })
    }
    for (const [name, route, headers] of cases) await check(name, route, headers)
    // A stored document written through the real Next PATCH, read by both.
    const patch = await fetch(`http://127.0.0.1:${nodePort}/api/codevalanche/studio-ui-state`, { method: "PATCH", headers: { ...good, "content-type": "application/json", origin: `http://127.0.0.1:${nodePort}` }, body: JSON.stringify({ sidebarCollapsed: true, collapsedProjectIds: ["cws_a", "cws_b"] }) })
    report.patchStatus = patch.status
    await check("ui state, stored by Next", "/api/codevalanche/studio-ui-state", good)

    for (const [label, route, headers] of [["health", "/api/health", {}], ["uiState", "/api/codevalanche/studio-ui-state", good], ["notices", "/api/codevalanche-desktop/third-party-notices", good]]) {
      await latency(`http://127.0.0.1:${nodePort}${route}`, headers, 50)
      await latency(`http://127.0.0.1:${rustPort}${route}`, headers, 50)
      report.latency[label] = { next: await latency(`http://127.0.0.1:${nodePort}${route}`, headers, 500), prototype: await latency(`http://127.0.0.1:${rustPort}${route}`, headers, 500) }
    }
    report.memory = { nextServerRssMb: await rssMb(node.child.pid), prototypeRssMb: await rssMb(rust.child.pid) }
    report.contractOk = report.cases.every(item => item.same)
    if (report.cases.some(item => item.status >= 500)) report.nextLogTail = node.log().replaceAll(secret, "[redacted]").replaceAll(launch, "[redacted]").slice(-3000)
    await mkdir(path.dirname(output), { recursive: true })
    await writeFile(output, JSON.stringify(report, null, 2) + "\n")
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.contractOk ? 0 : 1
  } finally {
    for (const child of servers) child.kill("SIGTERM")
    await wait(500)
    await rm(profile, { recursive: true, force: true })
  }
}
