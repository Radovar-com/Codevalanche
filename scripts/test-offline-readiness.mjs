import { spawn } from "node:child_process"
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { buildOfflineReadinessInvocations } from "./offline-readiness-plan.mjs"

// Deliberately no installation, downloads, live accounts or default port 3000.
const root = await mkdtemp(path.resolve(".audit-offline-"))
const envFile = path.resolve("next-env.d.ts")
const original = await readFile(envFile).catch(() => null)
const reservation = net.createServer()
await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve))
const port = reservation.address().port
const engineReservation = net.createServer()
await new Promise(resolve => engineReservation.listen(0, "127.0.0.1", resolve))
const enginePort = engineReservation.address().port
await new Promise(resolve => reservation.close(resolve))
await new Promise(resolve => engineReservation.close(resolve))
const tmp = path.join(root, "tmp")
await mkdir(tmp)
const inherited = Object.fromEntries(["SystemRoot", "SYSTEMROOT", "SystemDrive", "ComSpec", "PATH", "PATHEXT", "PROGRAMFILES", "ProgramFiles(x86)", "PROGRAMDATA", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "PLAYWRIGHT_BROWSERS_PATH", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "CI"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
const env = { ...inherited, TEMP: tmp, TMP: tmp, PORT: String(port), CODEVALANCHE_OFFLINE_ENGINE_PORT: String(enginePort), CODEVALANCHE_OFFLINE_READINESS_ROOT: root,
  CARGO_HOME: path.resolve(".audit-cargo"), npm_config_cache: path.resolve(".audit-npm-cache"),
  CODEVALANCHE_SESSION_SECRET: "offline-readiness-synthetic-session", CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
  CODEVALANCHE_IDENTITY_ADAPTER: "local-dev", CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY: "1",
  CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"), CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"), CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(root, "agent-events"),
  CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(root, "audit"), CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE: path.join(root, "models"), CODEVALANCHE_MANAGED_ENGINE_PORT: String(enginePort) }
for (const [key, value] of Object.entries(env)) if (key.startsWith("CODEVALANCHE_") && key !== "CODEVALANCHE_OFFLINE_READINESS_ROOT" && key !== "CODEVALANCHE_OFFLINE_ENGINE_PORT") env[key.replace("CODEVALANCHE_", "CREATOR_")] = value
async function run(args) {
  const child = spawn(process.execPath, args, { env, stdio: "inherit", windowsHide: true, shell: false })
  return await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", code => resolve(code ?? 1)) })
}
let status = 1
try {
  status = 0
  for (const invocation of buildOfflineReadinessInvocations()) {
    const code = await run(invocation)
    if (code !== 0) status = code
  }
} finally {
  if (original) await writeFile(envFile, original)
  if (status !== 0) {
    const evidence = path.resolve(".audit-offline-results", path.basename(root))
    await cp(path.join(root, "results"), evidence, { recursive: true }).catch(() => undefined)
    console.error(`Offline readiness failure evidence: ${evidence}`)
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
process.exitCode = status
