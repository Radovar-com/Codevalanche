/**
 * `npm run measure:resources` — where memory and CPU go, per process.
 *
 * Linux (this file's own harness): starts the built Next standalone server the
 * desktop sidecar runs, a real Chromium as the WebView stand-in, and the
 * native helpers the server spawns, against a throwaway profile seeded with
 * `MEASURE_CONVERSATIONS` conversations (default 2 000). It records, for every
 * process of the tree:
 *   - startup: time to a usable Studio, then RSS/PSS per process;
 *   - idle: RSS/PSS and CPU after `MEASURE_IDLE_MS` with no input (default 10 min);
 *   - use: RSS/PSS every `MEASURE_TREND_MS` while a driver opens conversations,
 *     scrolls the sidebar, opens Settings and switches the colour scheme for
 *     `MEASURE_USE_MS` (default 1 h), then RSS/PSS and CPU at the end;
 *   - evidence: heap snapshots (after GC) of the Node server and the renderer,
 *     summarised by constructor, and CPU profiles of both over the first
 *     `MEASURE_PROFILE_MS` of use, summarised by self time, and of both at rest
 *     (after the idle phase, and `MEASURE_SETTLE_MS` after the last action).
 * The report (`report.json` + `report.md`) ends with the top-10 consumers.
 *
 * Windows: the installed app (Tauri + WebView2 + sidecar + helpers) is measured
 * by `scripts/measure-codevalanche-desktop-performance.mjs`; this command
 * forwards its arguments there. Nothing Windows-only is claimed from Linux.
 *
 *   npm run measure:resources -- [outputDir]
 *   MEASURE_IDLE_MS=60000 MEASURE_USE_MS=300000 npm run measure:resources   (short run)
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { sampleLinuxProcessIdle } from "./measure-astra57-idle.mjs"
import { createApiRequestCensus, requestCensusMarkdown } from "./measure-api-requests.mjs"

const MB = 1024 * 1024
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const round = (value, digits = 1) => Number(value.toFixed(digits))

// ---------------------------------------------------------------------------
// Per-process memory from /proc
// ---------------------------------------------------------------------------

async function processTable() {
  const table = new Map()
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = await readFile(`/proc/${name}/stat`, "utf8")
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
      let args = (await readFile(`/proc/${name}/cmdline`, "utf8")).split("\0").filter(Boolean)
      // Chromium children and the Next server rewrite their title into one string.
      if (args.length === 1) args = args[0].split(" ")
      table.set(Number(name), { pid: Number(name), parent, args })
    } catch {}
  }
  return table
}

/** Names a process the way the report groups it: role first, never a path. */
export function classifyProcess(args, rootGroup, isRoot = false) {
  const exe = path.basename(args[0] ?? "")
  if (rootGroup === "next") {
    if (isRoot || args.some(arg => arg.endsWith("server.js"))) return "next-server"
    if (/^codevalanche-/.test(exe)) return exe.replace(/\.exe$/, "")
    if (/^(git|bash|sh)$/.test(exe)) return exe
    return exe === "node" ? "node-child" : exe || "unknown"
  }
  const type = args.find(arg => arg.startsWith("--type="))?.slice(7)
  if (!type) return "chromium-browser"
  if (type === "utility") {
    const sub = args.find(arg => arg.startsWith("--utility-sub-type="))?.slice(19) ?? ""
    return `chromium-utility${sub ? `:${sub.split(".").pop()}` : ""}`
  }
  return type === "renderer" ? "renderer" : `chromium-${type}`
}

async function memoryOf(pid) {
  const status = await readFile(`/proc/${pid}/status`, "utf8")
  const kb = key => Number(status.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1] ?? 0)
  let pssKb = null
  try { pssKb = Number((await readFile(`/proc/${pid}/smaps_rollup`, "utf8")).match(/^Pss:\s+(\d+)/m)?.[1] ?? 0) } catch {}
  return { rssMb: round(kb("VmRSS") / 1024), pssMb: pssKb === null ? null : round(pssKb / 1024), threads: kb("Threads") }
}

async function memorySnapshot(roots) {
  const table = await processTable(), processes = []
  for (const proc of table.values()) {
    let ancestor = proc.pid, group = null
    const seen = new Set()
    while (table.has(ancestor) && !seen.has(ancestor)) {
      seen.add(ancestor)
      if (roots.has(ancestor)) { group = roots.get(ancestor); break }
      ancestor = table.get(ancestor).parent
    }
    if (!group) continue
    try { processes.push({ pid: proc.pid, name: classifyProcess(proc.args, group, roots.has(proc.pid)), ...(await memoryOf(proc.pid)) }) } catch {}
  }
  processes.sort((a, b) => (b.pssMb ?? b.rssMb) - (a.pssMb ?? a.rssMb))
  const totals = { rssMb: round(processes.reduce((sum, p) => sum + p.rssMb, 0)), pssMb: round(processes.reduce((sum, p) => sum + (p.pssMb ?? 0), 0)) }
  return { processes, totals }
}

// ---------------------------------------------------------------------------
// Inspector access (Node server over its WebSocket, renderer over CDP)
// ---------------------------------------------------------------------------

async function inspectorSession(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error("inspector unavailable")) })
  let next = 0
  const pending = new Map(), listeners = new Map()
  socket.onmessage = event => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id); pending.delete(message.id)
      message.error ? reject(Error(message.error.message)) : resolve(message.result)
    } else if (message.method) listeners.get(message.method)?.(message.params)
  }
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => { const id = ++next; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })) }),
    on: (method, handler) => listeners.set(method, handler),
    off: method => listeners.delete(method),
    close: () => socket.close(),
  }
}

/** Takes a heap snapshot after GC through either session kind and summarises it. */
async function heapSnapshotSummary(session, keepPath) {
  const chunks = []
  session.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => chunks.push(chunk))
  await session.send("HeapProfiler.enable")
  await session.send("HeapProfiler.collectGarbage")
  await session.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false })
  session.off("HeapProfiler.addHeapSnapshotChunk")
  const text = chunks.join("")
  if (keepPath) await writeFile(keepPath, text)
  return summariseHeapSnapshot(JSON.parse(text))
}

/** Self size by (node type, constructor name), the "Summary" view of DevTools. */
export function summariseHeapSnapshot(snapshot, top = 15) {
  const { node_fields: fields, node_types: [types] } = snapshot.snapshot.meta
  const width = fields.length, typeAt = fields.indexOf("type"), nameAt = fields.indexOf("name"), sizeAt = fields.indexOf("self_size")
  const groups = new Map()
  let total = 0
  for (let i = 0; i < snapshot.nodes.length; i += width) {
    const type = types[snapshot.nodes[i + typeAt]], size = snapshot.nodes[i + sizeAt]
    total += size
    let name = type === "object" || type === "closure" || type === "native" ? snapshot.strings[snapshot.nodes[i + nameAt]] : `(${type})`
    if (name.length > 80) name = name.slice(0, 77) + "..."
    const group = groups.get(name) ?? { name, selfMb: 0, count: 0 }
    group.selfMb += size / MB; group.count++
    groups.set(name, group)
  }
  const ranked = [...groups.values()].sort((a, b) => b.selfMb - a.selfMb).slice(0, top).map(group => ({ ...group, selfMb: round(group.selfMb, 2) }))
  return { totalMb: round(total / MB, 1), nodes: snapshot.nodes.length / width, top: ranked }
}

/** Self time per function from a V8 CPU profile, with the source file (no host paths). */
export function summariseCpuProfile(profile, top = 15) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const hits = new Map()
  const intervals = profile.timeDeltas ?? []
  profile.samples?.forEach((id, index) => hits.set(id, (hits.get(id) ?? 0) + (intervals[index] ?? 0)))
  const functions = new Map()
  let totalUs = 0
  for (const [id, us] of hits) {
    const frame = byId.get(id)?.callFrame
    if (!frame) continue
    totalUs += us
    if (frame.functionName === "(idle)" || frame.functionName === "(program)") continue
    const file = frame.url ? frame.url.replace(/^(?:file:\/\/)?\/.*\/(\.next|node_modules)\//, "$1/").replace(/^https?:\/\/[^/]+\//, "/").split("?")[0] : "(native)"
    const key = `${frame.functionName || "(anonymous)"} ${file}:${frame.lineNumber + 1}`
    functions.set(key, (functions.get(key) ?? 0) + us)
  }
  const busyUs = [...functions.values()].reduce((sum, us) => sum + us, 0)
  return {
    profiledMs: round(totalUs / 1000, 0), busyMs: round(busyUs / 1000, 0),
    top: [...functions].sort((a, b) => b[1] - a[1]).slice(0, top).map(([fn, us]) => ({ fn, selfMs: round(us / 1000, 1) })),
  }
}

// ---------------------------------------------------------------------------
// The simulated-use driver
// ---------------------------------------------------------------------------

async function driveOnce(page, step, actions) {
  const kind = ["conversation", "scroll", "settings", "theme", "conversation"][step % 5]
  try {
    if (kind === "conversation") {
      const rows = page.getByText(/^Measured conversation \d+\.\d+$/)
      const count = await rows.count()
      if (count === 0) return void (actions.conversationMissing = (actions.conversationMissing ?? 0) + 1)
      await rows.nth((step * 7919) % count).click({ timeout: 5000 })
    } else if (kind === "scroll") {
      await page.mouse.move(120, 400)
      for (let i = 0; i < 8; i++) await page.mouse.wheel(0, step % 2 ? 1200 : -1200)
    } else if (kind === "settings") {
      const button = page.getByRole("button", { name: /^(Settings|Setări)$/ }).first()
      if (!(await button.count())) return void (actions.settingsMissing = (actions.settingsMissing ?? 0) + 1)
      await button.click({ timeout: 5000 })
      await wait(1500)
      await page.keyboard.press("Escape")
    } else {
      await page.emulateMedia({ colorScheme: step % 2 ? "dark" : "light" })
    }
    actions[kind] = (actions[kind] ?? 0) + 1
  } catch (error) {
    actions.failed = (actions.failed ?? 0) + 1
    actions.lastFailure = `${kind}: ${String(error.message).split("\n")[0].slice(0, 160)}`
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * Top-10 consumers, mixed on purpose: the biggest processes by PSS after use,
 * the largest heap groups of the server and the renderer, and the hottest
 * functions of both CPU profiles. Each row keeps its evidence column.
 */
export function topConsumers(report) {
  const rows = []
  const after = report.phases.find(phase => phase.name === "after-use") ?? report.phases.at(-1)
  for (const proc of after?.memory.processes.slice(0, 4) ?? []) rows.push({ what: `process ${proc.name}`, size: `${proc.pssMb ?? proc.rssMb} MB PSS`, weight: proc.pssMb ?? proc.rssMb, evidence: "/proc smaps_rollup after use" })
  for (const [label, summary] of [["server heap", report.heap?.server], ["renderer heap", report.heap?.renderer]]) {
    for (const group of summary?.top.slice(0, 3) ?? []) rows.push({ what: `${label}: ${group.name} ×${group.count}`, size: `${group.selfMb} MB`, weight: group.selfMb, evidence: "heap snapshot after GC" })
  }
  for (const [label, summary] of [["server CPU", report.cpu?.server], ["renderer CPU", report.cpu?.renderer], ["renderer idle CPU", report.cpu?.rendererIdle]]) {
    for (const fn of summary?.top.slice(0, 2) ?? []) rows.push({ what: `${label}: ${fn.fn}`, size: `${fn.selfMs} ms self / ${summary.profiledMs} ms`, weight: 0, evidence: "CPU profile, first minutes of use" })
  }
  return rows.slice(0, 10)
}

function markdown(report) {
  const lines = [`# measure:resources (${report.platform}, Node ${report.node})`, "", `Profile: ${report.seed.conversations} conversations in ${report.seed.projects} projects; idle ${report.idleMs / 60000} min; use ${report.useMs / 60000} min.`, "",
    `Startup: server ready ${report.startup.serverReadyMs} ms, Studio usable ${report.startup.studioUsableMs} ms after spawn (${report.startup.usableSignal}).`, "",
    "| Phase | Total PSS MB | Total RSS MB | Biggest processes (PSS MB) | Renderer JS heap MB (after GC) | DOM nodes | Server JS heap MB |", "|---|---|---|---|---|---|---|"]
  for (const phase of report.phases) {
    lines.push(`| ${phase.name} | ${phase.memory.totals.pssMb} | ${phase.memory.totals.rssMb} | ${phase.memory.processes.slice(0, 4).map(p => `${p.name} ${p.pssMb ?? p.rssMb}`).join(", ")} | ${phase.rendererHeapMb ?? "-"} | ${phase.domNodes ?? "-"} | ${phase.serverHeapMb ?? "-"} |`)
  }
  lines.push("", "| CPU sample | Group | % of one core | Wakeups/s |", "|---|---|---|---|")
  for (const sample of report.cpuSamples) for (const [group, value] of Object.entries(sample.groups)) lines.push(`| ${sample.name} | ${group} | ${value.cpuPercentOneCore} | ${value.schedulingEntriesPerSecond} |`)
  if (report.requestCensus) lines.push("", requestCensusMarkdown(report.requestCensus))
  lines.push("", "## Top 10 consumers", "", "| # | What | Size | Evidence |", "|---|---|---|---|")
  report.top10.forEach((row, index) => lines.push(`| ${index + 1} | ${row.what} | ${row.size} | ${row.evidence} |`))
  if (report.cycles?.length) lines.push("", "| Leak cycle (same 10 conversations) | Renderer JS heap MB after GC | DOM nodes |", "|---|---|---|", ...report.cycles.map(c => `| ${c.cycle} | ${c.rendererHeapMb} | ${c.domNodes} |`))
  for (const [label, summary] of Object.entries(report.cpu ?? {})) {
    lines.push("", `### CPU profile: ${label} (${summary.busyMs} ms busy of ${summary.profiledMs} ms)`, "", ...summary.top.map(row => `- ${row.selfMs} ms ${row.fn}`))
  }
  for (const [label, summary] of Object.entries(report.heap ?? {})) {
    if (summary) lines.push("", `### Heap after GC: ${label} (${summary.totalMb} MB)`, "", ...summary.top.map(row => `- ${row.selfMb} MB ${row.name} ×${row.count}`))
  }
  lines.push("", `Driver actions: ${JSON.stringify(report.actions)}`, "")
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Linux harness
// ---------------------------------------------------------------------------

export async function measureResources({
  serverRoot, outputDir, conversations = 2000, idleMs = 600_000, useMs = 3_600_000,
  trendMs = 300_000, profileMs = 120_000, cpuSampleMs = 30_000, settleMs = 60_000, cycles = 6, headless = true, keepSnapshots = false,
} = {}) {
  assert.equal(process.platform, "linux", "the Linux harness reads /proc")
  assert.ok(existsSync(path.join(serverRoot, "server.js")), "build first: next build (standalone server.js missing)")
  const { chromium } = await import("@playwright/test")
  await mkdir(outputDir, { recursive: true })
  const profile = await mkdtemp(path.join(os.tmpdir(), "measure-resources-"))
  const env = {
    ...process.env, CODEVALANCHE_DESKTOP_USER_DATA_DIR: profile, CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, "workspaces"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, "journal"),
  }
  const report = { node: process.version, platform: process.platform, startedAt: new Date().toISOString(), idleMs, useMs, phases: [], cpuSamples: [], actions: {} }
  const seedFile = path.join(profile, "seed.json")
  const seed = spawn(process.execPath, ["--experimental-strip-types", "--experimental-specifier-resolution=node", "scripts/measure-resources-seed.mjs", seedFile, String(conversations)], { env: { ...env, NODE_ENV: "test" }, stdio: "inherit" })
  assert.equal(await new Promise(resolve => seed.once("exit", resolve)), 0, "seeding failed")
  const seeded = JSON.parse(await readFile(seedFile, "utf8"))
  report.seed = { conversations: seeded.conversations, projects: seeded.projects.length, messages: seeded.messages, seedMs: seeded.seedMs }

  const secret = randomBytes(32).toString("hex"), launch = randomBytes(32).toString("hex")
  const port = String(20_000 + Math.floor(Math.random() * 20_000)), origin = `http://127.0.0.1:${port}`
  const serverEnv = {
    ...env, NODE_ENV: "production", PORT: port, HOSTNAME: "127.0.0.1", NEXT_TELEMETRY_DISABLED: "1",
    CODEVALANCHE_IDENTITY_ADAPTER: "desktop-cookie", CODEVALANCHE_SESSION_SECRET: secret, CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: launch,
    CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: path.resolve("desktop/native/rust/target/release/codevalanche-native-host"),
    CODEVALANCHE_CONTAINED_FS_PROBE_EXE: path.resolve("desktop/native/rust/target/release/codevalanche-contained-fs-probe"),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1", CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, "audit"),
  }
  const redact = text => String(text).replaceAll(secret, "[redacted]").replaceAll(launch, "[redacted]")
  const spawnedAt = performance.now()
  // The inspector port is opened but nothing attaches until the evidence step,
  // so startup and idle numbers carry no debugger overhead.
  const server = spawn(process.execPath, ["--inspect=127.0.0.1:0", path.join(serverRoot, "server.js")], { cwd: serverRoot, env: serverEnv, stdio: ["ignore", "pipe", "pipe"] })
  let log = "", inspectorUrl
  server.stdout.on("data", chunk => { log = (log + chunk).slice(-16000) })
  server.stderr.on("data", chunk => { log = (log + chunk).slice(-16000); inspectorUrl ??= String(chunk).match(/ws:\/\/\S+/)?.[0] })
  let browserProcess, browser, requestCensus
  try {
    for (let attempt = 0; ; attempt++) {
      try { const response = await fetch(origin + "/api/codevalanche/auth/session", { headers: { "x-codevalanche-desktop-launch-token": launch }, signal: AbortSignal.timeout(5000) }); if (response.status < 500) break } catch {}
      if (attempt >= 240 || server.exitCode !== null) throw Error("server did not start: " + redact(log))
      await wait(250)
    }
    report.startup = { serverReadyMs: Math.round(performance.now() - spawnedAt) }
    const chromeProfile = path.join(profile, "chromium")
    browserProcess = spawn(chromium.executablePath(), ["--remote-debugging-port=0", "--user-data-dir=" + chromeProfile, "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage", ...(headless ? ["--headless=new"] : []), "about:blank"], { env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" }, stdio: "ignore" })
    let debuggingPort
    for (let attempt = 0; attempt < 100 && !debuggingPort; attempt++) {
      try { debuggingPort = (await readFile(path.join(chromeProfile, "DevToolsActivePort"), "utf8")).split("\n")[0] } catch { await wait(100) }
    }
    assert.ok(debuggingPort, "Chromium did not expose its debugging port")
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + debuggingPort, { noDefaults: true })
    const context = browser.contexts()[0]
    await context.setExtraHTTPHeaders({ "x-codevalanche-desktop-launch-token": launch })
    const claims = { tenantId: "local-dev", userId: "local-user", groups: ["owner"], provider: "local", source: "local-dev", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
    const payload = Buffer.from(JSON.stringify({ claims, jti: randomBytes(16).toString("hex"), issuedAtMs: Date.now() })).toString("base64url")
    await context.addCookies([{ name: "codevalanche_session", value: payload + "." + createHmac("sha256", secret).update(payload).digest("base64url"), url: origin }])
    requestCensus = createApiRequestCensus(context, { origin })
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", error => errors.push(redact(error.message).slice(0, 300)))
    const navigation = await page.goto(origin + "/studio", { waitUntil: "load" })
    assert.equal(navigation?.status(), 200, "Studio HTTP " + navigation?.status())
    // Usable = the composer can take text. A seeded sidebar row is reported too.
    const composer = page.locator("textarea, [contenteditable=true]").first()
    await composer.waitFor({ state: "visible", timeout: 120_000 })
    report.startup.studioUsableMs = Math.round(performance.now() - spawnedAt)
    report.startup.usableSignal = "composer visible"
    const body = await page.locator("body").innerText()
    assert.ok(!/Sign in to continue|Application error|Internal Server Error/i.test(body), "Studio is blocked")

    const roots = new Map([[server.pid, "next"], [browserProcess.pid, "chromium"]])
    const cdp = await context.newCDPSession(page)
    // After a forced GC, so the trend shows what is retained, not garbage.
    const rendererHeap = async () => { await cdp.send("HeapProfiler.collectGarbage"); return round((await cdp.send("Runtime.getHeapUsage")).usedSize / MB) }
    const domNodes = () => page.evaluate(() => document.getElementsByTagName("*").length)
    const phase = async name => {
      const entry = { name, at: new Date().toISOString(), memory: await memorySnapshot(roots), rendererHeapMb: await rendererHeap().catch(() => null), domNodes: await domNodes().catch(() => null) }
      report.phases.push(entry)
      report.requestCensus = requestCensus.snapshot()
      await writeFile(path.join(outputDir, "report.json"), JSON.stringify(report, null, 2) + "\n")
      console.log(`${name}: PSS ${entry.memory.totals.pssMb} MB, renderer heap ${entry.rendererHeapMb} MB, DOM ${entry.domNodes}`)
      return entry
    }
    const cpu = async name => { const value = await sampleLinuxProcessIdle(roots, cpuSampleMs); report.cpuSamples.push({ name, seconds: round(value.seconds), groups: value.groups }) }
    await wait(5000)
    requestCensus.beginPhase("idle")
    await phase("startup")
    report.startupView = await page.evaluate(() => {
      const all = [...document.getElementsByTagName("*")], size = element => element.getElementsByTagName("*").length
      // The smallest subtrees that still hold most of the page: what the DOM is made of.
      const heavy = all.filter(element => size(element) > 500 && [...element.children].every(child => size(child) <= 500))
        .map(element => ({ tag: element.tagName.toLowerCase(), label: element.getAttribute("aria-label") ?? element.getAttribute("data-testid") ?? null, nodes: size(element), children: element.children.length }))
      const animations = document.getAnimations().filter(animation => animation.playState === "running")
      return { domNodes: all.length, heavy, runningAnimations: animations.length, infiniteAnimations: animations.filter(animation => animation.effect?.getTiming().iterations === Infinity).map(animation => `${animation.effect?.target?.tagName?.toLowerCase()}:${animation.animationName ?? "web-animation"}`) }
    })
    await wait(Math.max(0, idleMs - cpuSampleMs))
    await cpu("idle")
    await phase("idle")

    // Idle evidence: who still runs with nobody touching the app.
    requestCensus.beginPhase("idle-evidence")
    const nodeSession = inspectorUrl ? await inspectorSession(inspectorUrl) : null
    report.cpu = {}
    await nodeSession?.send("Profiler.enable"); await nodeSession?.send("Profiler.setSamplingInterval", { interval: 1000 }); await nodeSession?.send("Profiler.start")
    await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 1000 }); await cdp.send("Profiler.start")
    await wait(cpuSampleMs)
    report.cpu.rendererIdle = summariseCpuProfile((await cdp.send("Profiler.stop")).profile)
    if (nodeSession) report.cpu.serverIdle = summariseCpuProfile((await nodeSession.send("Profiler.stop")).profile)

    // Use: profile the first minutes on both sides, then keep driving.
    await nodeSession?.send("Profiler.enable"); await nodeSession?.send("Profiler.setSamplingInterval", { interval: 1000 }); await nodeSession?.send("Profiler.start")
    await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 1000 }); await cdp.send("Profiler.start")
    requestCensus.beginPhase("normal-use")
    const useStarted = Date.now()
    let step = 0, profiling = true, nextTrend = useStarted + trendMs
    while (Date.now() - useStarted < useMs) {
      await driveOnce(page, step++, report.actions)
      await wait(2000)
      if (profiling && Date.now() - useStarted >= profileMs) {
        profiling = false
        report.cpu.renderer = summariseCpuProfile((await cdp.send("Profiler.stop")).profile)
        if (nodeSession) report.cpu.server = summariseCpuProfile((await nodeSession.send("Profiler.stop")).profile)
      }
      if (Date.now() >= nextTrend) { nextTrend += trendMs; await phase(`use+${Math.round((Date.now() - useStarted) / 60000)}min`) }
    }
    requestCensus.beginPhase("leak-check")
    if (profiling) {
      report.cpu.renderer = summariseCpuProfile((await cdp.send("Profiler.stop")).profile)
      if (nodeSession) report.cpu.server = summariseCpuProfile((await nodeSession.send("Profiler.stop")).profile)
    }
    // Leak check: the same ten conversations, opened again and again. A bounded
    // app returns to the same retained heap and DOM size after every cycle.
    report.cycles = []
    const rows = page.getByText(/^Measured conversation \d+\.\d+$/)
    const visible = Math.min(10, await rows.count())
    for (let cycle = 0; cycle < cycles && visible > 0; cycle++) {
      for (let i = 0; i < visible; i++) { await rows.nth(i).click({ timeout: 5000 }).catch(() => {}); await wait(1500) }
      await wait(2000)
      report.cycles.push({ cycle: cycle + 1, rendererHeapMb: await rendererHeap(), domNodes: await domNodes() })
      console.log(`cycle ${cycle + 1}: renderer heap ${report.cycles.at(-1).rendererHeapMb} MB, DOM ${report.cycles.at(-1).domNodes}`)
    }

    // Back to rest: nothing should keep running once the user stops.
    requestCensus.beginPhase("after-use-idle")
    await wait(settleMs)
    await cpu("after-use-idle")
    await nodeSession?.send("Profiler.start"); await cdp.send("Profiler.start")
    await wait(cpuSampleMs)
    report.cpu.rendererAfterUseIdle = summariseCpuProfile((await cdp.send("Profiler.stop")).profile)
    if (nodeSession) report.cpu.serverAfterUseIdle = summariseCpuProfile((await nodeSession.send("Profiler.stop")).profile)
    const after = await phase("after-use")
    requestCensus.beginPhase("heap-evidence")
    report.heap = {
      renderer: await heapSnapshotSummary({ send: (m, p) => cdp.send(m, p), on: (m, h) => cdp.on(m, h), off: m => cdp.removeAllListeners(m) }, keepSnapshots && path.join(outputDir, "renderer.heapsnapshot")),
      server: nodeSession ? await heapSnapshotSummary(nodeSession, keepSnapshots && path.join(outputDir, "server.heapsnapshot")) : null,
    }
    after.serverHeapMb = report.heap.server?.totalMb ?? null
    nodeSession?.close()
    report.errors = errors
    report.top10 = topConsumers(report)
    report.requestCensus = requestCensus.finish()
    report.finishedAt = new Date().toISOString()
    await writeFile(path.join(outputDir, "report.json"), JSON.stringify(report, null, 2) + "\n")
    await writeFile(path.join(outputDir, "report.md"), markdown(report))
    return report
  } finally {
    // Preserve the census even when navigation or a later evidence step fails.
    // Detach before closing Chromium so teardown traffic does not enter a phase.
    if (requestCensus) await writeFile(path.join(outputDir, "request-census.json"), JSON.stringify(requestCensus.finish(), null, 2) + "\n").catch(() => {})
    await browser?.close().catch(() => {}); browserProcess?.kill("SIGTERM")
    server.kill("SIGTERM")
    await new Promise(resolve => { if (server.exitCode !== null) return resolve(); server.once("exit", resolve); setTimeout(() => { server.kill("SIGKILL"); resolve() }, 5000).unref() })
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

/** The standalone server sits at `.next/standalone[/<path from the tracing root>]/server.js`. */
export function findStandaloneRoot(start = path.resolve(".next/standalone")) {
  if (existsSync(path.join(start, "server.js"))) return start
  const relative = path.relative(process.env.CODEVALANCHE_TURBOPACK_ROOT_OVERRIDE || process.cwd(), process.cwd())
  return path.join(start, relative)
}

if (process.argv[1] === import.meta.filename) {
  if (process.platform === "win32") {
    console.log("Windows: the installed app is measured by measure-codevalanche-desktop-performance.mjs (forwarding arguments).")
    const child = spawn(process.execPath, [path.resolve("scripts/measure-codevalanche-desktop-performance.mjs"), ...process.argv.slice(2)], { stdio: "inherit" })
    child.once("exit", code => process.exit(code ?? 1))
  } else {
    const [outputDir = "test-results/measure-resources"] = process.argv.slice(2)
    const number = (name, fallback) => Number(process.env[name] ?? fallback)
    const report = await measureResources({
      serverRoot: process.env.MEASURE_SERVER_ROOT || findStandaloneRoot(), outputDir,
      conversations: number("MEASURE_CONVERSATIONS", 2000), idleMs: number("MEASURE_IDLE_MS", 600_000), useMs: number("MEASURE_USE_MS", 3_600_000),
      trendMs: number("MEASURE_TREND_MS", 300_000), profileMs: number("MEASURE_PROFILE_MS", 120_000), cpuSampleMs: number("MEASURE_CPU_SAMPLE_MS", 30_000), settleMs: number("MEASURE_SETTLE_MS", 60_000), cycles: number("MEASURE_CYCLES", 6),
      headless: process.env.MEASURE_HEADED !== "1", keepSnapshots: process.env.MEASURE_KEEP_SNAPSHOTS === "1",
    })
    console.log(markdown(report))
  }
}
