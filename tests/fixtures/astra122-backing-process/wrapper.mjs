import { spawn } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"

const args = process.argv.slice(2)
const value = (name) => {
  const index = args.indexOf(name)
  if (index < 0 || !args[index + 1]) throw new Error(`missing fixture argument ${name}`)
  return args[index + 1]
}
const mode = value("--mode")
const marker = value("--marker")
const port = Number(value("--port"))
const safeEnv = Object.fromEntries(["PATH", "TMPDIR", "LANG", "LC_ALL"].flatMap((key) =>
  typeof process.env[key] === "string" ? [[key, process.env[key]]] : []))

// Both children inherit this fixture's native process group. Neither uses
// detached/setsid: ordinary descendants are the lifetime contract under test.
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
  env: safeEnv, stdio: "ignore", shell: false,
})
let helper = null
if (mode !== "startup-fail") {
  helper = spawn(value("--fake-engine"), [
    "--port", String(port), "--model", "astra122-backing-process", "--token-count", "1",
    "--token-interval-ms", "1",
    ...(mode === "startup-owner-loss" ? ["--ready-delay-ms", "1500"] : []),
  ], { env: safeEnv, stdio: ["ignore", "ignore", "inherit"], shell: false })
}
appendFileSync(marker, `${JSON.stringify({ rootPid: process.pid, helperPid: helper?.pid ?? null, sleeperPid: sleeper.pid, port, mode })}\n`)

if (mode === "startup-fail") {
  process.stderr.write("astra122 backing fixture exited before readiness\n")
  process.exit(9)
}

helper.on("error", () => process.exit(10))
helper.on("exit", (code) => process.exit(code || 11))
if (mode === "rootexit-gated") {
  const exitFile = value("--exit-file")
  setInterval(() => {
    if (existsSync(exitFile)) process.exit(7)
  }, 10)
}
