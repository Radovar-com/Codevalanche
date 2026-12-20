/**
 * Focused ASTRA-119 app-state parity and resource measurement.
 *
 * Build the real Next standalone server and canonical native release helper,
 * then run with Node v24.18.1:
 *   node scripts/astra119/contract-and-bench.mjs [standalone-root] [native-host] [output.json]
 *
 * Each backend runs sequentially with its own identically API-seeded profile.
 * Defaults: 50 warmup + 500 measured requests PER METHOD, for each of the small
 * and >1 MiB documents. No provider, model, or agent APIs are called.
 */
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import { sessionCookie } from "../astra102/contract-and-bench.mjs"

const execFileAsync = promisify(execFile)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const ROUTE = "/api/codevalanche/studio-ui-state"
const NODE_VERSION = "v24.18.1"
const round = value => Number(value.toFixed(3))
const sha256 = value => createHash("sha256").update(value).digest("hex")

/** Only the durable document's timestamp and HTTP Date are clocks. */
export function comparableResponse(status, headers, text) {
  const comparedHeaders = Object.fromEntries([...headers].map(([key, value]) => [key, key === "date" ? "<clock>" : value]))
  let body = text
  if ((headers.get("content-type") ?? "").includes("json")) {
    body = JSON.parse(text)
    if (typeof body?.studioUiState?.updatedAt === "string") {
      assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body.studioUiState.updatedAt)
        && Number.isFinite(Date.parse(body.studioUiState.updatedAt)), "invalid app-state updatedAt clock")
      body.studioUiState.updatedAt = "<clock>"
    }
  }
  return { status, headers: comparedHeaders, body }
}

export function parseProcStat(text) {
  const opening = text.indexOf("("), closing = text.lastIndexOf(")")
  assert.ok(opening > 0 && closing > opening, "invalid /proc stat")
  const tail = text.slice(closing + 2).trim().split(/\s+/)
  return { pid: Number(text.slice(0, opening).trim()), name: text.slice(opening + 1, closing), ppid: Number(tail[1]),
    userTicks: Number(tail[11]), systemTicks: Number(tail[12]), startTicks: Number(tail[19]) }
}

export function selectProcessTree(processes, rootPid) {
  const included = new Set([rootPid])
  for (let changed = true; changed;) {
    changed = false
    for (const process of processes) if (included.has(process.ppid) && !included.has(process.pid)) {
      included.add(process.pid); changed = true
    }
  }
  return processes.filter(process => included.has(process.pid))
}

export function cpuDelta(before, after, { ticksPerSecond, elapsedMs, requests }) {
  const previous = new Map(before.map(process => [process.pid, process]))
  let userTicks = 0, systemTicks = 0
  for (const process of after) {
    const old = previous.get(process.pid)
    const sameLifetime = old?.startTicks === process.startTicks
    userTicks += Math.max(0, process.userTicks - (sameLifetime ? old.userTicks : 0))
    systemTicks += Math.max(0, process.systemTicks - (sameLifetime ? old.systemTicks : 0))
  }
  const cpuMs = (userTicks + systemTicks) * 1000 / ticksPerSecond
  return { userTicks, systemTicks, cpuMs: round(cpuMs), cpuMsPerRequest: round(cpuMs / requests),
    cpuPercentOneCore: round(cpuMs / elapsedMs * 100) }
}

export function quantiles(observations) {
  assert.ok(observations.length, "cannot calculate empty latency sample")
  const sorted = [...observations].sort((a, b) => a - b)
  const at = quantile => round(sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)])
  return { count: sorted.length, p50Ms: at(.5), p95Ms: at(.95), p99Ms: at(.99) }
}

export function largeSeed() {
  return {
    lastModelPreference: { modelId: "codex:benchmark", reasoningEffort: "high" },
    collapsedProjectIds: ["ws_benchmark"], sidebarCollapsed: false,
    sidebarOrganizerState: "o".repeat(150_000),
    rendererPreferences: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [
      `codevalanche-studio:pane-layout:v2:benchmark:c${index}`, String(index).padStart(2, "0") + "p".repeat(27_998),
    ])),
  }
}

export async function requireInputs({ serverRoot, nativeHost, nodeVersion = process.version }) {
  assert.equal(nodeVersion, NODE_VERSION, `Use exact Node ${NODE_VERSION}; got ${nodeVersion}`)
  assert.equal(process.platform, "linux", "focused resource measurement requires Linux /proc")
  await access(path.join(serverRoot, "server.js")).catch(() => { throw Error("standalone server missing; build first") })
  await access(nativeHost, constants.X_OK).catch(() => { throw Error("native helper missing or not executable; build the canonical release host first") })
}

async function processesBelow(rootPid, nativeHost) {
  const entries = await readdir("/proc")
  const all = (await Promise.all(entries.filter(entry => /^\d+$/.test(entry)).map(async pid => {
    try {
      const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"))
      const executable = await readlink(`/proc/${pid}/exe`).catch(() => "")
      const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0")
      // Record granted capability names only; command lines can contain paths.
      const capabilities = executable === nativeHost
        ? args.flatMap((argument, index) => argument === "--capability" ? [args[index + 1]] : []) : []
      return { ...stat, executable, capabilities }
    } catch { return null }
  }))).filter(Boolean)
  return Promise.all(selectProcessTree(all, rootPid).map(async process => {
    const rollup = await readFile(`/proc/${process.pid}/smaps_rollup`, "utf8").catch(() => "")
    const status = await readFile(`/proc/${process.pid}/status`, "utf8").catch(() => "")
    const rssKb = Number(rollup.match(/^Rss:\s+(\d+)/m)?.[1] ?? status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0)
    const pss = rollup.match(/^Pss:\s+(\d+)/m)?.[1]
    return { ...process, group: process.executable === nativeHost ? "rustHelpers" : "node",
      rssMb: round(rssKb / 1024), pssMb: pss === undefined ? null : round(Number(pss) / 1024) }
  }))
}

function memory(processes) {
  return Object.fromEntries(["node", "rustHelpers"].map(group => {
    const members = processes.filter(process => process.group === group)
    return [group, { processCount: members.length, rssMb: round(members.reduce((sum, process) => sum + process.rssMb, 0)),
      pssMb: members.some(process => process.pssMb === null) ? null : round(members.reduce((sum, process) => sum + process.pssMb, 0)),
      processes: members.map(process => ({ pid: process.pid, ppid: process.ppid, name: process.name,
        ...(group === "rustHelpers" ? { capabilities: process.capabilities } : {}),
        rssMb: process.rssMb, pssMb: process.pssMb, userTicks: process.userTicks, systemTicks: process.systemTicks, startTicks: process.startTicks })) }]
  }))
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function stopServer(child) {
  // Each standalone server owns a fresh process group, including its native
  // pool. Terminate that entire group even if the server already exited.
  try { process.kill(-child.pid, "SIGTERM") } catch (error) { if (error.code !== "ESRCH") throw error }
  if (child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), wait(3000)])
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
  }
}

async function startServer({ serverRoot, nativeHost, profile, backend, secret, launch, redact }) {
  const port = await freePort(), origin = `http://127.0.0.1:${port}`
  const env = {
    ...process.env, NODE_ENV: "production", PORT: String(port), HOSTNAME: "127.0.0.1", NEXT_TELEMETRY_DISABLED: "1",
    CODEVALANCHE_IDENTITY_ADAPTER: "desktop-cookie", CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY: "0",
    CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH: "", CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET: "",
    CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch,
    CODEVALANCHE_DESKTOP_API_BACKEND: backend, CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: nativeHost,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, "workspaces"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, "journal"),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1", CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, "audit"),
  }
  const startedAt = performance.now()
  const child = spawn(process.execPath, [path.join(serverRoot, "server.js")], { cwd: serverRoot, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  let log = "", spawnError
  child.on("error", error => { spawnError = error })
  child.stdout.on("data", data => { log = (log + data).slice(-12_000) })
  child.stderr.on("data", data => { log = (log + data).slice(-12_000) })
  const owner = { tenantId: "local-dev", userId: "local-user", groups: ["owner"], provider: "local", source: "local-dev", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
  const good = { "x-codevalanche-desktop-launch-token": launch, cookie: `codevalanche_session=${sessionCookie(secret, owner)}`,
    "x-request-id": "astra119-focused-contract" }
  try {
    while (performance.now() - startedAt < 60_000) {
      if (spawnError || child.exitCode !== null) throw Error(`standalone failed to start: ${redact(spawnError ?? log)}`)
      try {
        const response = await fetch(origin + "/api/codevalanche/auth/session", {
          headers: { "x-codevalanche-desktop-launch-token": launch }, signal: AbortSignal.timeout(1000),
        })
        await response.arrayBuffer()
        if (response.status < 500) return { child, origin, good, owner, readyMs: round(performance.now() - startedAt), log: () => redact(log) }
      } catch {}
      await wait(50)
    }
    throw Error(`standalone startup timed out: ${redact(log)}`)
  } catch (error) {
    await stopServer(child)
    throw error
  }
}

async function request(server, { method = "GET", body, headers = server.good } = {}) {
  const response = await fetch(server.origin + ROUTE, {
    method, headers: { ...headers, ...(method === "PATCH" ? { origin: server.origin, "content-type": "application/json" } : {}) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  return { comparable: comparableResponse(response.status, response.headers, text), bytes: Buffer.byteLength(text) }
}

const SMALL_SEED = {
  lastModelPreference: { modelId: "codex:benchmark", reasoningEffort: "high" }, collapsedProjectIds: ["ws_one", "ws_two"],
  sidebarCollapsed: false, sidebarOrganizerState: '{"groups":["bench"]}', rendererPreferences: { theme: "dark", "codevalanche.analytics.consent": "false" },
}

async function contractVectors(server, secret) {
  const cases = []
  const check = async (name, input, expectedStatus) => {
    const result = await request(server, input)
    assert.equal(result.comparable.status, expectedStatus, `${name}: ${JSON.stringify(result.comparable.body).slice(0, 1500)}`)
    cases.push({ name, ...result })
    return result
  }
  await check("empty GET", {}, 200)
  await check("missing launch token", { headers: { cookie: server.good.cookie, "x-request-id": "astra119-focused-contract" } }, 403)
  await check("forged session", { headers: { ...server.good, cookie: `codevalanche_session=${sessionCookie("wrong", server.owner)}` } }, 401)
  await check("expired session", { headers: { ...server.good, cookie: `codevalanche_session=${sessionCookie(secret, { ...server.owner, expiresAt: "2020-01-01T00:00:00.000Z" })}` } }, 401)
  await check("seed every field through PATCH", { method: "PATCH", body: SMALL_SEED }, 200)
  await check("seeded GET", {}, 200)
  await check("sparse PATCH preserves other fields", { method: "PATCH", body: { sidebarCollapsed: true } }, 200)
  await check("preference deletion and addition", { method: "PATCH", body: { rendererPreferences: { theme: null, "codevalanche.analytics.installation": "bench" } } }, 200)
  await check("nullable values clear", { method: "PATCH", body: { lastModelPreference: null, sidebarOrganizerState: null, sidebarCollapsed: null } }, 200)
  await check("malformed JSON", { method: "PATCH", body: "{" }, 400)
  await check("unknown-only body", { method: "PATCH", body: { unknown: true } }, 400)
  await check("invalid schema", { method: "PATCH", body: { sidebarCollapsed: "yes", collapsedProjectIds: [7] } }, 400)
  await check("unknown preference", { method: "PATCH", body: { rendererPreferences: { unknown: "no" } } }, 400)
  await check("GET after refusals", {}, 200)
  await check("unicode and normalization", { method: "PATCH", body: { lastModelPreference: { modelId: "  codex:日本語🚀  " }, collapsedProjectIds: [" ws_one ", "ws_one"], rendererPreferences: { theme: "surrogate\ud800" } } }, 200)
  await check("large valid >1 MiB PATCH", { method: "PATCH", body: largeSeed() }, 200)
  await check("large valid >1 MiB GET", {}, 200)
  return cases
}

async function workload(server, { label, seed, warmup, measured, ticksPerSecond, nativeHost }) {
  // PATCH merges preference keys. Explicitly remove the previous vector's
  // keys through the same API so the small workload really has a small file.
  const existing = await request(server)
  assert.equal(existing.comparable.status, 200, `${label}: pre-seed read failed`)
  const removals = Object.fromEntries(Object.keys(existing.comparable.body.studioUiState.rendererPreferences).map(key => [key, null]))
  const seedPatch = { ...seed, rendererPreferences: { ...removals, ...seed.rendererPreferences } }
  const seeded = await request(server, { method: "PATCH", body: seedPatch })
  assert.equal(seeded.comparable.status, 200, `${label}: API seeding failed`)
  assert.deepEqual(seeded.comparable.body.studioUiState.rendererPreferences, seed.rendererPreferences, `${label}: previous preferences survived seeding`)
  if (label === "small") assert.ok(seeded.bytes < 16_384, "small workload retained a large document")
  else assert.ok(seeded.bytes > 1024 * 1024, "large workload document must exceed 1 MiB")
  const once = async (method, index) => {
    const startedAt = performance.now()
    const response = await request(server, method === "GET" ? {} : { method: "PATCH", body: { sidebarCollapsed: index % 2 === 0 } })
    const ms = performance.now() - startedAt
    assert.equal(response.comparable.status, 200, `${label} ${method} failed`)
    return { ms, bytes: response.bytes }
  }
  for (let index = 0; index < warmup; index++) { await once("GET", index); await once("PATCH", index) }
  const before = await processesBelow(server.child.pid, nativeHost)
  const startedAt = performance.now(), get = [], patch = []
  let responseBytes = 0
  for (let index = 0; index < measured; index++) {
    const read = await once("GET", index), write = await once("PATCH", index)
    get.push(read.ms); patch.push(write.ms); responseBytes += read.bytes + write.bytes
  }
  const elapsedMs = performance.now() - startedAt
  const after = await processesBelow(server.child.pid, nativeHost)
  const requests = measured * 2
  return {
    label, seedBodyBytes: Buffer.byteLength(JSON.stringify(seedPatch)), seededResponseBytes: seeded.bytes,
    warmupPerMethod: warmup, measuredPerMethod: measured,
    requests, elapsedMs: round(elapsedMs), requestsPerSecond: round(requests / (elapsedMs / 1000)), responseBytes,
    latency: { GET: quantiles(get), PATCH: quantiles(patch), mixed: quantiles([...get, ...patch]) },
    memoryBefore: memory(before), memoryAfter: memory(after),
    cpu: Object.fromEntries(["node", "rustHelpers"].map(group => [group,
      cpuDelta(before.filter(process => process.group === group), after.filter(process => process.group === group), {
        ticksPerSecond, elapsedMs, requests,
      })])),
    unobservedExitedPids: before.filter(process => !after.some(later => later.pid === process.pid && later.startTicks === process.startTicks)).map(process => process.pid),
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  return value
}

function responseEvidence(result) {
  const normalized = JSON.stringify(stable(result.comparable.body))
  return { status: result.comparable.status, headers: result.comparable.headers, responseBytes: result.bytes,
    bodySha256AfterClockMask: sha256(normalized), ...(normalized.length <= 16_384 ? { body: result.comparable.body } : { bodyOmittedAboveBytes: 16_384 }) }
}

export async function runBenchmark({ serverRoot, nativeHost, warmup = 50, measured = 500 } = {}) {
  await requireInputs({ serverRoot, nativeHost })
  assert.ok(Number.isInteger(warmup) && warmup >= 0 && Number.isInteger(measured) && measured > 0, "counts must be positive integers (warmup may be zero)")
  const ticksPerSecond = Number((await execFileAsync("getconf", ["CLK_TCK"])).stdout.trim())
  assert.ok(ticksPerSecond > 0)
  const root = await mkdtemp(path.join(os.tmpdir(), "astra119-focused-"))
  const secret = randomBytes(32).toString("hex"), launch = randomBytes(32).toString("hex")
  const redact = value => String(value).replaceAll(secret, "[secret]").replaceAll(launch, "[launch-token]")
    .replaceAll(root, "<temporary-profile>").replaceAll(serverRoot, "<standalone>").replaceAll(nativeHost, "<native-host>").replaceAll(process.cwd(), "<repository>")
  const report = { schema: "astra119.focused-benchmark@1", startedAt: new Date().toISOString(), node: process.version, platform: process.platform,
    route: ROUTE, methodology: { sequentialBackends: ["node", "rust"], perBackendIsolatedProfile: true,
      seedsWrittenThroughHttpApi: true, clocksMasked: ["HTTP Date", "studioUiState.updatedAt"],
      latencyIncludes: "HTTP request, complete response transfer and JSON decoding", procClockTicksPerSecond: ticksPerSecond,
      cpuIncludes: "user+system ticks; helpers grouped by exact executable and parent tree; warmup excluded",
      memory: "Linux /proc smaps_rollup RSS/PSS; Node tree and native helper pool reported separately",
      responseBodies: "Deep equality for all cases; full-body SHA-256 after clock mask recorded; large bodies omitted from report only" },
    nativeHostSha256: sha256(await readFile(nativeHost)), backends: {}, contracts: [], contractOk: false }
  const results = {}
  try {
    for (const backend of ["node", "rust"]) {
      const profile = path.join(root, backend)
      await mkdir(profile)
      const server = await startServer({ serverRoot, nativeHost, profile, backend, secret, launch, redact })
      try {
        const backendReport = report.backends[backend] = { startupReadyMs: server.readyMs, workloads: [] }
        results[backend] = await contractVectors(server, secret)
        backendReport.afterContracts = memory(await processesBelow(server.child.pid, nativeHost))
        if (backend === "rust") assert.ok(backendReport.afterContracts.rustHelpers.processes.some(process => process.capabilities.includes("workspace_read")),
          "rust backend produced no native workspace_read helper; Node atomic-write helpers do not prove Rust app-state dispatch")
        for (const [label, seed] of [["small", SMALL_SEED], ["large-valid-over-1MiB", largeSeed()]]) {
          backendReport.workloads.push(await workload(server, { label, seed, warmup, measured, ticksPerSecond, nativeHost }))
        }
        if (backend === "rust") results.rustFinal = await request(server)
      } catch (error) {
        report.backends[backend].error = redact(error.message)
        report.backends[backend].serverLogTail = server.log().slice(-3000)
        throw error
      } finally { await stopServer(server.child) }
    }
    for (let index = 0; index < results.node.length; index++) {
      const node = results.node[index], rust = results.rust[index]
      let same = true
      try { assert.deepEqual(rust.comparable, node.comparable) } catch { same = false }
      report.contracts.push({ name: node.name, same, node: responseEvidence(node), rust: responseEvidence(rust) })
    }
    const fallback = await startServer({ serverRoot, nativeHost, profile: path.join(root, "rust"), backend: "node", secret, launch, redact })
    try {
      const readBack = await request(fallback)
      let same = true
      try { assert.deepEqual(readBack.comparable, results.rustFinal.comparable) } catch { same = false }
      report.fallbackNodeReadsRustProfile = { same, node: responseEvidence(readBack), rust: responseEvidence(results.rustFinal) }
    } finally { await stopServer(fallback.child) }
    report.contractOk = report.contracts.every(item => item.same) && report.fallbackNodeReadsRustProfile.same
  } catch (error) {
    report.error = redact(error.message)
  } finally {
    report.completedAt = new Date().toISOString()
    await rm(root, { recursive: true, force: true })
  }
  return report
}

if (process.argv[1] === import.meta.filename) {
  const { findStandaloneRoot } = await import("../measure-resources.mjs")
  const [serverRoot = findStandaloneRoot(), nativeHost = path.resolve("desktop/native/rust/target/release/codevalanche-native-host"),
    output = "audit/ASTRA-119/focused-benchmark.json"] = process.argv.slice(2)
  try {
    const report = await runBenchmark({ serverRoot: path.resolve(serverRoot), nativeHost: path.resolve(nativeHost),
      warmup: Number(process.env.ASTRA119_BENCH_WARMUP ?? 50), measured: Number(process.env.ASTRA119_BENCH_MEASURED ?? 500) })
    await mkdir(path.dirname(output), { recursive: true })
    await writeFile(output, JSON.stringify(report, null, 2) + "\n")
    console.log(JSON.stringify({ output, contractOk: report.contractOk, cases: report.contracts.length,
      error: report.error, backends: Object.fromEntries(Object.entries(report.backends).map(([name, data]) => [name, {
        startupReadyMs: data.startupReadyMs, workloads: data.workloads.map(workload => ({ label: workload.label, latency: workload.latency, cpu: workload.cpu,
          memoryBefore: workload.memoryBefore, memoryAfter: workload.memoryAfter })),
      }])) }, null, 2))
    process.exitCode = report.contractOk ? 0 : 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
