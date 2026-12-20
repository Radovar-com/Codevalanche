import { chromium } from "@playwright/test"
import { createHash } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, cp, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"

if (process.version !== "v24.18.1") throw new Error("ASTRA75 requires Node 24.18.1")
await readFile(".next/BUILD_ID")
const root = await mkdtemp(path.resolve(".audit-astra75-"))
const evidence = path.resolve(process.env.ASTRA75_EVIDENCE ?? path.join(".audit-astra75-results", path.basename(root)))
await mkdir(path.dirname(evidence), { recursive: true })
await mkdir(evidence)
await mkdir(path.join(root, "tmp"))
const socket = net.createServer()
await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const inherited = Object.fromEntries(["PATH", "SystemRoot", "PLAYWRIGHT_BROWSERS_PATH"].flatMap(k => process.env[k] ? [[k, process.env[k]]] : []))
const nativeRoot = path.resolve("desktop/native/rust/target/release")
const env = { ...inherited, NODE_OPTIONS: `--import=${path.resolve("tests/fixtures/astra75-network-guard.mjs")}`, ASTRA75_NETWORK_LOG: path.join(evidence, "network.ndjson"), CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: path.join(nativeRoot, "codevalanche-native-host"), CODEVALANCHE_CONTAINED_FS_PROBE_EXE: path.join(nativeRoot, "codevalanche-contained-fs-probe"), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.resolve(chromium.executablePath(), "../../.."), CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  TMP: path.join(root, "tmp"), TEMP: path.join(root, "tmp"), PORT: String(port),
  HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost,127.0.0.1",
  CODEVALANCHE_OFFLINE_READINESS_ROOT: root, ASTRA75_EVIDENCE: evidence, ASTRA75_RESULTS: path.join(evidence, "results.json"),
  CODEVALANCHE_IDENTITY_ADAPTER: "desktop-cookie", CODEVALANCHE_SESSION_SECRET: "offline-readiness-synthetic-session",
  CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: "astra75-synthetic-launch-token",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"), CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
  CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(root, "agent-events"), CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(root, "audit") }
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
await writeFile(path.join(evidence, "run.json"), JSON.stringify({
  node: process.version, chromium: chromium.executablePath().split(path.sep).slice(-3).join("/"),
  buildId: (await readFile(".next/BUILD_ID", "utf8")).trim(),
  branch: execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim(),
  head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  diffSha256: sha256(execFileSync("git", ["diff"])),
  importSourceSha256: sha256(await readFile("app/studio/settings/_components/CodevalancheDesktopImportSection.tsx")),
  startedAt: new Date().toISOString(), command: ["npm", "run", "test:astra75", "--", ...process.argv.slice(2)],
}, null, 2) + "\n")
const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "-c", "playwright.astra75.config.ts", ...process.argv.slice(2)], { env, stdio: "inherit" })
const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", code => resolve(code ?? 1)) })
await cp(path.join(root, "results"), path.join(evidence, "artifacts"), { recursive: true }).catch(() => {})
const report = JSON.parse(await readFile(path.join(evidence, "results.json"), "utf8"))
const cases = []
function visit(suites) {
  for (const suite of suites) {
    for (const spec of suite.specs ?? []) for (const item of spec.tests ?? []) cases.push({
      title: spec.title, file: spec.file, line: spec.line, status: item.status,
      results: item.results.map(result => ({ status: result.status, duration: result.duration,
        errors: result.errors.map(error => String(error.message ?? error.value).replaceAll(process.cwd() + path.sep, "")) })),
    })
    visit(suite.suites ?? [])
  }
}
visit(report.suites)
await writeFile(path.join(evidence, "summary.json"), JSON.stringify({ exitCode: code, stats: report.stats, cases }, null, 2) + "\n")
process.exitCode = code
