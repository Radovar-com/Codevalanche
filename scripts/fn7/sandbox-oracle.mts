// L7a oracle: what Node's Codex elevated Windows sandbox code answers, run on
// Node's real `lib/desktop/codexCliWindowsElevatedSandbox.ts` (and, under it,
// the real app-server metadata session) against a scripted `codex app-server`
// child. Writes `tests/fixtures/fn7-sandbox/sandbox-node.json`, which the
// shell's native sandbox (`native_composition/codex_sandbox.rs` and FN-7's
// `local_host::sandbox`) replays:
//
//  - `status` / `setup`: the frames Node writes to the app-server and the
//    route body (`codex/windows-sandbox/route.ts`'s own projection of the
//    library result: a thrown read is `status_unavailable`, a thrown setup
//    `setup_failed`). A setup whose CLI never sends `setupCompleted` never
//    answers in Node (`hung`).
//  - `projections`: `projectCodexWindowsElevatedSandboxStatus` over the
//    config value `readCodexConfigWindowsSandboxMode` reads.
//  - `threadConfig`: `resolveCodexWindowsElevatedSandboxThreadConfig` over
//    platform, home kind, probe and share answers, with the probe's home and
//    the share call it made.
//  - `probe`: `probeCodevalancheCodexWindowsElevatedSandbox` over real files,
//    as a sequence of steps with the answers and the spawns they cost.
//  - `share`: `shareCodexWindowsElevatedSandboxSetup` over real folders (on
//    POSIX Node's `junction` link is a symlink).
//
//   node --experimental-strip-types scripts/fn7/sandbox-oracle.mts
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { registerRepositoryImportResolution } from "../../tests/_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const repo = path.resolve(import.meta.dirname, "../..")
const sandbox = await import("../../lib/desktop/codexCliWindowsElevatedSandbox.ts")

type Reply = { result?: unknown; error?: unknown; exit?: true; silent?: true }
type Note = { method: string; params?: unknown }
type Script = { replies: Record<string, Reply[]>; before?: Record<string, Note[]>; after?: Record<string, Note[]> }

/** A scripted app-server child: answers each request from the script, in order. */
function fakeChild(script: Script, frames: unknown[]) {
  const child = new EventEmitter() as EventEmitter & Record<string, any>
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.pid = 4242
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    child.stdout.end()
    child.stderr.end()
    setImmediate(() => { child.emit("exit", 0); child.emit("close", 0, null) })
  }
  child.kill = () => { close(); return true }
  child.closeFake = close
  const send = (message: unknown) => { if (!closed) child.stdout.write(JSON.stringify(message) + "\n") }
  const replies: Record<string, Reply[]> = JSON.parse(JSON.stringify(script.replies))
  let buffered = ""
  child.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8")
    let at
    while ((at = buffered.indexOf("\n")) >= 0) {
      const frame = JSON.parse(buffered.slice(0, at))
      buffered = buffered.slice(at + 1)
      frames.push(frame)
      if (frame.id === undefined) continue
      for (const note of script.before?.[frame.method] ?? []) send(note)
      const reply = (replies[frame.method] ?? []).shift() ?? { error: { code: -32601, message: "unscripted" } }
      if (reply.exit) { close(); continue }
      if (reply.silent) continue
      send(reply.error !== undefined ? { id: frame.id, error: reply.error } : { id: frame.id, result: reply.result })
      for (const note of script.after?.[frame.method] ?? []) send(note)
    }
  })
  return child
}

const initialize = { result: { userAgent: "codex/0.162.1", codexHome: "/fixture/home" } }
const config = (sandboxValue: unknown): Reply => ({ result: { config: sandboxValue === undefined ? {} : { windows: { sandbox: sandboxValue } }, origins: {} } })
const ready = (status: unknown): Reply => ({ result: { status } })
const failure = { error: { code: -32000, message: "fixture failure" } }

function input(script: Script, frames: unknown[], timeoutMs?: number) {
  let child: ReturnType<typeof fakeChild> | null = null
  return {
    executablePath: "/fixture/codex", env: { CODEX_HOME: "/fixture/home", PATH: "/usr/bin" }, cwd: "/fixture", platform: "win32" as const,
    spawnImpl: () => (child = fakeChild(script, frames)) as never,
    terminateProcessTree: () => { child?.closeFake(); return true },
    ...(timeoutMs ? { timeoutMs } : {}),
  }
}

/** Node's frames, the client version written as a placeholder. */
function shaped(frames: any[]) {
  return frames.map((frame) => frame.method === "initialize" ? { ...frame, params: { ...frame.params, clientInfo: { ...frame.params.clientInfo, version: "<version>" } } } : frame)
}

const statusCases: [string, Script, number?][] = [
  ["elevated and ready", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("ready")] } }],
  ["elevated, update required", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("updateRequired")] } }],
  ["elevated, not configured", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("notConfigured")] } }],
  ["unelevated and ready", { replies: { initialize: [initialize], "config/read": [config("unelevated")], "windowsSandbox/readiness": [ready("ready")] } }],
  ["no windows section", { replies: { initialize: [initialize], "config/read": [config(undefined)], "windowsSandbox/readiness": [ready("notConfigured")] } }],
  ["padded mode", { replies: { initialize: [initialize], "config/read": [config("  elevated \n")], "windowsSandbox/readiness": [ready("ready")] } }],
  ["blank mode", { replies: { initialize: [initialize], "config/read": [config("   ")], "windowsSandbox/readiness": [ready("ready")] } }],
  ["numeric mode", { replies: { initialize: [initialize], "config/read": [config(7)], "windowsSandbox/readiness": [ready("ready")] } }],
  ["unknown readiness", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("weird")] } }],
  ["readiness not an object", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [{ result: "ready" }] } }],
  ["config not an object", { replies: { initialize: [initialize], "config/read": [{ result: { config: "elevated" } }], "windowsSandbox/readiness": [ready("ready")] } }],
  ["config/read refused", { replies: { initialize: [initialize], "config/read": [failure] } }],
  ["readiness refused", { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [failure] } }],
  ["initialize refused", { replies: { initialize: [failure] } }],
  ["the CLI exits before initialize", { replies: { initialize: [{ exit: true }] } }],
  ["the CLI never answers config/read", { replies: { initialize: [initialize], "config/read": [{ silent: true }] } }, 300],
]

const completed = (params: unknown): Note => ({ method: "windowsSandbox/setupCompleted", params })
const setupCases: [string, Script][] = [
  ["set up", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("ready")] },
    after: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: true, error: null })] },
  }],
  ["completed before the start answer", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("ready")] },
    before: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: true, error: null })] },
  }],
  ["other notifications first", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready("updateRequired")] },
    after: { "windowsSandbox/setupStart": [{ method: "account/updated", params: {} }, { method: "windowsSandbox/progress", params: { success: false } }, completed({ mode: "elevated", success: true })] },
  }],
  ["not started", { replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: false } }] } }],
  ["start answer without started", { replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: {} }] } }],
  ["UAC declined", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }] },
    after: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: false, error: "  The operation was canceled by the user. " })] },
  }],
  ["failed without a reason", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }] },
    after: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: false })] },
  }],
  ["failed with a blank reason", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }] },
    after: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: false, error: "  " })] },
  }],
  ["completion params not an object", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }] },
    after: { "windowsSandbox/setupStart": [completed("done")] },
  }],
  ["start refused", { replies: { initialize: [initialize], "windowsSandbox/setupStart": [failure] } }],
  ["status read after setup refused", {
    replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }], "config/read": [failure] },
    after: { "windowsSandbox/setupStart": [completed({ mode: "elevated", success: true })] },
  }],
  ["the CLI exits after starting", { replies: { initialize: [initialize], "windowsSandbox/setupStart": [{ result: { started: true } }] }, after: { "windowsSandbox/setupStart": [] } }],
]

const hung = Symbol("hung")
const within = <T,>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<typeof hung>((resolve) => setTimeout(() => resolve(hung), ms))])

const status = []
for (const [name, script, timeoutMs] of statusCases) {
  const frames: unknown[] = []
  let body
  try {
    body = { ok: true, supported: true, status: await sandbox.readCodevalancheCodexWindowsElevatedSandboxStatus(input(script, frames, timeoutMs)) }
  } catch {
    body = { ok: false, supported: true, error: "status_unavailable" }
  }
  status.push({ name, script, body, frames: shaped(frames as any[]) })
}

const setup = []
for (const [name, script] of setupCases) {
  const frames: unknown[] = []
  const run = input(script, frames)
  let body: unknown
  if (name === "the CLI exits after starting") {
    // The CLI goes away once it said it started; Node's completion promise is
    // tied to no failure, so the route never answers.
    const pending = sandbox.startCodevalancheCodexWindowsElevatedSandboxSetup(run)
    setTimeout(() => run.terminateProcessTree(), 50)
    const settled = await within(pending.then((r) => r, () => "thrown" as const), 1_000)
    body = settled === hung ? "hung" : settled
  } else {
    try {
      const result = await sandbox.startCodevalancheCodexWindowsElevatedSandboxSetup(run)
      body = result.ok ? { ok: true, status: result.status } : { ok: false, error: result.error }
    } catch {
      body = { ok: false, error: "setup_failed" }
    }
  }
  setup.push({ name, script, body, frames: shaped(frames as any[]) })
}

const projections = []
for (const value of ["elevated", " elevated ", "unelevated", "mxc", "", "  ", null, 3, true, { x: 1 }, undefined]) {
  for (const readiness of ["ready", "notConfigured", "updateRequired", null]) {
    const mode = sandbox.readCodexConfigWindowsSandboxMode(value === undefined ? {} : { windows: { sandbox: value } })
    projections.push({ value: value === undefined ? "<absent>" : value, readiness, status: sandbox.projectCodexWindowsElevatedSandboxStatus(mode, readiness as never) })
  }
}

const threadConfig = []
for (const platform of ["win32", "linux", "darwin"] as const) {
  for (const generatedHome of [false, true]) {
    for (const probe of ["ready", "not ready", "throws"] as const) {
      for (const share of ["linked", "refused", "throws"] as const) {
        for (const sameHome of [false, true]) {
          const asked: string[] = []
          const shared: unknown[] = []
          const result = await sandbox.resolveCodexWindowsElevatedSandboxThreadConfig({
            platform, generatedHome, runHome: sameHome ? "/fixture/person" : "/fixture/generated", sourceHome: "/fixture/person",
            probe: async (home) => { asked.push(home); if (probe === "throws") throw new Error("probe"); return probe === "ready" },
            share: async (homes) => { shared.push(homes); if (share === "throws") throw new Error("share"); return share === "linked" },
          })
          threadConfig.push({ platform, generatedHome, probe, share, sameHome, result, asked, shared })
        }
      }
    }
  }
}

// The probe over real files: each step's answer and the spawns it cost.
const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "l7a-probe-"))
const home = path.join(probeRoot, "home")
const executable = path.join(probeRoot, "codex.exe")
fs.mkdirSync(home)
fs.writeFileSync(executable, "binary-1")
let spawns = 0
let nextStatus: "ready" | "updateRequired" | "refused" = "ready"
const probeInput = () => ({
  home, executablePath: executable, env: { PATH: "/usr/bin" }, cwd: probeRoot, platform: "win32" as const,
  spawnImpl: () => {
    spawns += 1
    const replies: Script = nextStatus === "refused"
      ? { replies: { initialize: [initialize], "config/read": [failure] } }
      : { replies: { initialize: [initialize], "config/read": [config("elevated")], "windowsSandbox/readiness": [ready(nextStatus)] } }
    const child = fakeChild(replies, [])
    current = child
    return child as never
  },
  terminateProcessTree: () => { current?.closeFake(); return true },
})
let current: ReturnType<typeof fakeChild> | null = null
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true }); fs.writeFileSync(path.join(home, file), text) }
const steps: { step: string; answer?: boolean; spawns: number }[] = []
const probeStep = async (step: string) => { const answer = await sandbox.probeCodevalancheCodexWindowsElevatedSandbox(probeInput()); steps.push({ step, answer, spawns }) }
const act = (step: string, action: () => void) => { action(); steps.push({ step, spawns }) }
await probeStep("no setup files: no spawn")
act("write the marker only", () => write(".sandbox/setup_marker.json", "{}"))
await probeStep("one setup file: no spawn")
act("write the users file and the config", () => { write(".sandbox-secrets/sandbox_users.json", "{}"); write("config.toml", "[windows]\nsandbox = \"elevated\"\n") })
await probeStep("set up and ready: one spawn")
await probeStep("unchanged: remembered")
act("the config changes; Codex now says update required", () => { write("config.toml", "[windows]\nsandbox = \"elevated\"\n# changed\n"); nextStatus = "updateRequired" })
await probeStep("a changed config asks again")
await probeStep("not ready is remembered too")
act("the binary changes; Codex now refuses", () => { fs.writeFileSync(executable, "binary-2-longer"); nextStatus = "refused" })
await probeStep("a refused read answers no")
act("Codex answers again", () => { nextStatus = "ready" })
await probeStep("a refusal is not remembered")
act("forget remembered answers", () => sandbox.resetCodevalancheCodexWindowsElevatedSandboxProbeCache())
await probeStep("after a reset Codex is asked again")
act("remove the users file", () => fs.rmSync(path.join(home, ".sandbox-secrets/sandbox_users.json")))
await probeStep("a removed setup file: no spawn")
fs.rmSync(probeRoot, { recursive: true, force: true })

// Share over real folders.
const shareRoot = fs.mkdtempSync(path.join(os.tmpdir(), "l7a-share-"))
const share = []
for (const [name, prepare] of [
  ["the person's own home", (source: string, _home: string) => ({ sourceHome: source, home: source })],
  ["a fresh generated home", (source: string, home: string) => ({ sourceHome: source, home })],
  ["one folder already present", (source: string, home: string) => { fs.mkdirSync(path.join(home, ".sandbox"), { recursive: true }); fs.writeFileSync(path.join(home, ".sandbox", "own.txt"), "kept"); return { sourceHome: source, home } }],
  ["the generated home is a file", (source: string, home: string) => { fs.writeFileSync(home, "x"); return { sourceHome: source, home } }],
] as const) {
  const case_root = fs.mkdtempSync(path.join(shareRoot, "case-"))
  const source = path.join(case_root, "person")
  for (const dir of [".sandbox", ".sandbox-secrets"]) fs.mkdirSync(path.join(source, dir), { recursive: true })
  fs.writeFileSync(path.join(source, ".sandbox", "setup_marker.json"), "{}")
  const homes = prepare(source, path.join(case_root, "generated"))
  let result: unknown
  try {
    result = await sandbox.shareCodexWindowsElevatedSandboxSetup(homes)
  } catch {
    result = "throws"
  }
  const entries: Record<string, string> = {}
  for (const dir of [".sandbox", ".sandbox-secrets"]) {
    const link = path.join(homes.home, dir)
    let info: fs.Stats | undefined
    try { info = fs.lstatSync(link, { throwIfNoEntry: false }) } catch { info = undefined }
    entries[dir] = !info ? "absent" : info.isSymbolicLink() ? `link:${path.relative(case_root, fs.readlinkSync(link))}` : "folder"
  }
  share.push({ name, result, entries })
}
fs.rmSync(shareRoot, { recursive: true, force: true })

const out = path.join(repo, "tests/fixtures/fn7-sandbox/sandbox-node.json")
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify({ status, setup, projections, threadConfig, probe: steps, share }, null, 2) + "\n")
console.log(`wrote ${path.relative(repo, out)}: ${status.length} status, ${setup.length} setup, ${projections.length} projections, ${threadConfig.length} thread configs, ${steps.length} probe steps, ${share.length} share cases`)
process.exit(0)
