// L5c: the engine-control starter, for desktop/native/rust/
// codevalanche-agent-runtime/src/provider_routes/engine/control.rs. Runs
// Node's real code (codevalancheDesktopManagedLocalEngineSidecar.ts,
// codevalancheDesktopManagedLocalEngine.ts, the trust module, the load plan,
// the llama-server and chat-template locators and the Browse installs reader)
// over synthetic scratch folders and fake control-plane executables. Nothing
// real is read.
// Writes tests/fixtures/fn3-agent-runtime/engine-control-node.json.
//
//   FN3_TEST_ROOT=<empty folder> node scripts/fn3/engine-control-oracle.mts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

assert.equal(process.version, "v24.24.0")
assert.equal(process.platform, "linux")
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/engine-control-node.json")
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(process.env.FN3_TEST_ROOT || os.tmpdir(), "engine-control-oracle-")))
const ROOT = "<ROOT>"
const rel = (value: unknown): unknown => typeof value === "string" ? value.split(scratch).join(ROOT) : value
const relMap = (env: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => [k, rel(v)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

const baseEnv = { ...process.env }
function setEnv(env: Record<string, string>) {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
}
const userData = path.join(scratch, "user-data")
const engineRoot = path.join(userData, "codevalanche-engine")
fs.mkdirSync(engineRoot, { recursive: true })
const sandboxHome = path.join(scratch, "home")
fs.mkdirSync(sandboxHome, { recursive: true })
const quietEnv = { PATH: "/usr/bin:/bin", HOME: sandboxHome, CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData }
setEnv(quietEnv)
process.chdir(scratch)

const sidecar = await import(path.join(root, "lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts"))
const managed = await import(path.join(root, "lib/desktop/codevalancheDesktopManagedLocalEngine.ts"))
const trust = await import(path.join(root, "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts"))
const llamaPort = await import(path.join(root, "lib/desktop/codevalancheDesktopManagedLlamaServerConfig.ts"))
const chatTemplate = await import(path.join(root, "lib/desktop/codevalancheDesktopLlamaChatTemplateLaunch.ts"))
const llamaBinary = await import(path.join(root, "lib/desktop/codevalancheDesktopLlamaServerBinaryResolution.ts"))
const browse = await import(path.join(root, "lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts"))
const state = await import(path.join(root, "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts"))

const catchMessage = (fn: () => unknown): { ok: true; value: unknown } | { ok: false; error: string } => {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error: (error as Error).message } }
}

// ---------------------------------------------------------------- executable
const exeCases = [
  { env: {}, exists: [] as string[] },
  { env: { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: " /opt/ec/bin " }, exists: ["/opt/ec/bin"] },
  { env: { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: "/opt/ec/missing" }, exists: [] },
  { env: { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: "   " }, exists: [] },
  { env: { CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: " /res " }, exists: ["/res/runtime/engine-control/codevalanche-engine-control"] },
  { env: { CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: "/res" }, exists: ["/work/desktop/native/rust/engine-host/target/debug/codevalanche-engine-control"] },
  { env: {}, exists: ["/work/desktop/native/rust/engine-host/target/release/codevalanche-engine-control", "/work/desktop/native/rust/engine-host/target/debug/codevalanche-engine-control"] },
  { env: { CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: "/opt/ec/missing", CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: "/res" }, exists: ["/res/runtime/engine-control/codevalanche-engine-control"] },
].map((c) => {
  const resolution = sidecar.resolveCodevalancheEngineControlExecutable(c.env, { platform: "linux", cwd: "/work", exists: (p: string) => c.exists.includes(p) })
  return { ...c, cwd: "/work", executable: resolution.executable, searched: resolution.searched }
})

// ---------------------------------------------------------------- knobs, diagnostics, locations
const knobCases = [
  { source: {}, child: { CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS: "5", CODEVALANCHE_REMOTE_KILL_SWITCH_PATH: "/old" } },
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/u/./x/../y", CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS: " 90 ", CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS: "16384" }, child: {} },
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "relative/dir", CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS: "  " }, child: { CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS: "1" } },
  { source: { CREATOR_DESKTOP_USER_DATA_DIR: "/legacy" }, child: {} },
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/u", APPDATA: "/appdata" }, child: {} },
].map((c) => {
  const child: Record<string, string> = { ...c.child }
  sidecar.applyCodevalancheManagedLocalEngineRuntimeKnobEnv(child, c.source)
  return { ...c, result: relMap(child) }
})
const diagnosticCases = [
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/u" }, child: {} },
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/u", CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH: " /log/f.jsonl " }, child: {} },
  { source: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/u", CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH: "  " }, child: { CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH: "/stale" } },
  { source: { CREATOR_DESKTOP_USER_DATA_DIR: "/legacy" }, child: {} },
].map((c) => {
  const child: Record<string, string> = { ...c.child }
  sidecar.applyCodevalancheEngineControlDiagnosticsEnv(child, c.source)
  return { ...c, result: child }
})
const llamaPortCases = [{}, { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "12000" }, { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: " 0x2EE1 " },
  { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "70000" }, { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "1.5" }, { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "x" },
  { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "1e3" }, { CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "" }]
  .map((env) => ({ env, port: llamaPort.resolveCodevalancheManagedLlamaServerPort(env) }))
const chatTemplateCases = [
  { env: {}, resourcesPath: null, repositoryRoot: "/repo" },
  { env: { CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR: " /t " }, resourcesPath: "/res", repositoryRoot: "/repo" },
  { env: { CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: " /pres " }, resourcesPath: null, repositoryRoot: "/repo" },
  { env: {}, resourcesPath: "/res", repositoryRoot: "/repo" },
].map((c) => ({ ...c, dir: chatTemplate.resolveCodevalancheLlamaChatTemplateDirectory({ env: c.env, ...(c.resourcesPath ? { resourcesPath: c.resourcesPath } : {}), repositoryRoot: c.repositoryRoot }) }))
const llamaIdentityCases = [
  { env: { CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE: " /opt/llama-server " } },
  { env: {} },
].map((c) => ({ ...c, result: catchMessage(() => llamaBinary.resolveCodevalancheManagedLlamaServerLaunchIdentity({ env: c.env, platform: "linux", arch: "x64" })) }))

// ---------------------------------------------------------------- ownership
const livenesses = ["alive", "dead", "unknown"]
const fingerprintsSeen = ["match", "mismatch", "unknown"]
const sampleLock = { pid: 4242, port: 11540, token: "synthetic-engine-token-0001", startedAt: "x", engineName: "node-llama-cpp", script: "/e", generation: 3, processStartedAtMs: 1, executable: "/e", executableIdentity: "1:2" }
const ownership = [false, true].flatMap((present) => [false, true].flatMap((endpointTrusted) => livenesses.flatMap((liveness) => fingerprintsSeen.map((executableFingerprint) => {
  const verdict = trust.decideCodevalancheManagedLocalEngineLockOwnership({ lock: present ? sampleLock : null, endpointTrusted, liveness, executableFingerprint })
  return { present, endpointTrusted, liveness, executableFingerprint, verdict, describe: trust.describeCodevalancheManagedLocalEngineLockOwnership(verdict) }
}))))

// Executable fingerprints over real files.
const exeDir = path.join(scratch, "exe")
fs.mkdirSync(exeDir, { recursive: true })
const exeFile = path.join(exeDir, "engine-control")
fs.writeFileSync(exeFile, "#!/bin/sh\n")
fs.utimesSync(exeFile, new Date(1_700_000_000_123), new Date(1_700_000_000_456))
const stat = fs.statSync(exeFile)
const exeIdentity = `${stat.size}:${Math.floor(stat.mtimeMs)}`
const fingerprintCases = [
  { executable: exeFile, executableIdentity: exeIdentity },
  { executable: exeFile, executableIdentity: "1:1" },
  { executable: path.join(exeDir, "gone"), executableIdentity: exeIdentity },
  { executable: "   ", executableIdentity: exeIdentity },
  { executable: exeFile, executableIdentity: "unavailable" },
].map((c) => ({ executable: rel(c.executable), executableIdentity: c.executableIdentity, mtimeMs: 1_700_000_000_456, size: stat.size, verdict: trust.readCodevalancheManagedLocalEngineExecutableFingerprint(c) }))

// Reclaim scripts: every dependency injected and recorded.
const reclaimScripts = [
  { lock: null, trusted: false, liveness: "dead", fingerprint: "match", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: true, liveness: "dead", fingerprint: "mismatch", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "dead", fingerprint: "match", remove: "ok", write: "ok" },
  { lock: { ...sampleLock, generation: 0 }, trusted: false, liveness: "dead", fingerprint: "match", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "alive", fingerprint: "mismatch", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "unknown", fingerprint: "mismatch", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "alive", fingerprint: "match", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "unknown", fingerprint: "unknown", remove: "ok", write: "ok" },
  { lock: sampleLock, trusted: false, liveness: "dead", fingerprint: "match", remove: "ok", write: "EACCES: permission denied" },
  { lock: { ...sampleLock, generation: 0 }, trusted: false, liveness: "dead", fingerprint: "match", remove: "EBUSY: resource busy", write: "ok" },
]
const reclaims = []
for (const script of reclaimScripts) {
  const calls: unknown[] = []
  const result = await sidecar.reclaimCodevalancheManagedLocalEngineStaleLock({
    readLock: async () => { calls.push("readLock"); return script.lock },
    isEndpointTrusted: async () => { calls.push("trusted"); return script.trusted },
    probeLiveness: (pid: number) => { calls.push(["liveness", pid]); return script.liveness },
    readExecutableFingerprint: () => { calls.push("fingerprint"); return script.fingerprint },
    removeLock: async (p: string) => { calls.push(["remove", p]); if (script.remove !== "ok") throw new Error(script.remove) },
    writeReclaimMarker: async (p: string, contents: string) => { calls.push(["write", p, contents]); if (script.write !== "ok") throw new Error(script.write) },
    now: () => new Date("2026-11-03T08:00:00.000Z"),
    lockPath: "/engine/engine.lock",
  })
  reclaims.push({ script, calls, result })
}
const markers = [null, 1, 7].flatMap((g) => ["owner_pid_gone", "owner_start_fingerprint_mismatch"].map((reason) => ({ previousGeneration: g, reason, text: sidecar.buildCodevalancheManagedLocalEngineLockReclaimMarker({ previousGeneration: g, reason, reclaimedAt: "2026-11-03T08:00:00.000Z" }) })))

// ---------------------------------------------------------------- the start, end to end over fake executables
// A fake control plane that never becomes trusted: its stderr, its exit and
// the environment it was given are what Node's start reports.
const fakeDir = path.join(scratch, "fake")
fs.mkdirSync(fakeDir, { recursive: true })
const fakes: Record<string, string> = {
  crash: "#!/bin/sh\necho 'first line' >&2\necho '   ' >&2\nprintf '  second  \\r\\nthird\\n' >&2\necho fourth >&2\necho fifth >&2\necho sixth >&2\necho seventh >&2\necho 'eighth with ünïcödé and a long tail' >&2\nexit 3\n",
  quiet: "#!/bin/sh\nexit 0\n",
  signal: "#!/bin/sh\necho boom >&2\nkill -TERM $$\n",
  env: "#!/bin/sh\nenv > \"$(dirname \"$0\")/../child-env.txt\"\nexit 1\n",
}
for (const [name, body] of Object.entries(fakes)) {
  fs.writeFileSync(path.join(fakeDir, name), body, { mode: 0o755 })
}
// The hardware and autotune advisories are not part of the native starter.
const keepLine = (line: string) => !/hardware fingerprint unavailable|autotune table unavailable/.test(line)
const sidecarState = state.getManagedEngineState()
async function startWith(env: Record<string, string>) {
  setEnv(env)
  sidecarState.externalServerAvailable = false
  sidecarState.sidecar = null
  sidecarState.startPromise = null
  const lines: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  ;(process.stderr as any).write = (chunk: unknown) => { lines.push(String(chunk)); return true }
  try {
    await sidecar.maybeStartCodevalancheManagedLocalEngineSidecar(async () => false)
    return { ok: true, lines: lines.filter(keepLine).map(rel) }
  } catch (error) {
    return { ok: false, error: rel((error as Error).message), lines: lines.filter(keepLine).map(rel) }
  } finally {
    ;(process.stderr as any).write = write
  }
}
const startCases = []
for (const name of ["crash", "quiet", "signal"]) {
  const env = { ...quietEnv, CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: path.join(fakeDir, name) }
  startCases.push({ fake: name, env: relMap(env), outcome: await startWith(env) })
}
{
  const env = { ...quietEnv }
  startCases.push({ fake: null, env: relMap(env), outcome: await startWith(env) })
}

// The environment Node hands the control plane, read back from the child.
const envOut = path.join(scratch, "child-env.txt")
const templateDir = path.join(scratch, "templates")
const childEnvSource = {
  PATH: "/usr/bin:/bin",
  HOME: sandboxHome,
  LANG: "C.UTF-8",
  NODE_ENV: "test",
  SECRET_API_KEY: "must-not-pass",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData,
  CODEVALANCHE_MANAGED_ENGINE_PORT: "11987",
  CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS: "120",
  CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE: "/opt/llama/llama-server",
  CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT: "11988",
  CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR: templateDir,
  CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE: path.join(fakeDir, "env"),
  FAKE_ENV_OUT: envOut,
}
const childEnvOutcome = await startWith(childEnvSource)
const childEnvRead = Object.fromEntries(fs.readFileSync(envOut, "utf8").split("\n").filter(Boolean).map((line) => {
  const at = line.indexOf("=")
  return [line.slice(0, at), rel(line.slice(at + 1))]
}).filter(([key]) => key !== "PWD" && key !== "SHLVL" && key !== "_").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

// ---------------------------------------------------------------- Browse installs
const browseInstalls = [
  { modelId: "creator-local:zeta.model:q4_k_m", tag: "zeta.model:q4_k_m", id: "hf-zeta-model-q4_k_m", repoId: "zeta/model", file: "model-Q4_K_M.gguf", quant: "Q4_K_M", sha256: "d".repeat(64), sizeBytes: 4_000_000_000, revision: "e".repeat(40), displayName: "  Zeta   Model  ", url: "https://huggingface.co/zeta/model/resolve/x", contextLength: 32768, registeredAt: "2026-11-01T00:00:00.000Z" },
  { modelId: "creator-local:alpha.model:q8_0", tag: "alpha.model:q8_0", id: "hf-alpha-model-q8_0", repoId: "alpha/model", file: "model-Q8_0.gguf", quant: "Q8_0", sha256: "f".repeat(64), sizeBytes: 2_000_000_000, revision: "e".repeat(40), displayName: "Alpha", url: "https://huggingface.co/alpha/model/resolve/x", registeredAt: "2026-11-01T00:00:00.000Z" },
  { modelId: "creator-local:bad", tag: "bad", id: "bad", repoId: "b/b", file: "b.gguf", quant: "Q4", sha256: "XYZ", sizeBytes: 1, revision: "e".repeat(40), displayName: "Bad", url: "https://huggingface.co/b", registeredAt: "x" },
  { modelId: "creator-local:qwen3.8:27b", tag: "qwen3.8:27b", id: "dup", repoId: "d/d", file: "d.gguf", quant: "Q4", sha256: "a".repeat(64), sizeBytes: 5, revision: "e".repeat(40), displayName: "Dup", url: "https://huggingface.co/d", registeredAt: "x" },
]
fs.writeFileSync(path.join(userData, "codevalanche-local-ai-browse-installs.json"), JSON.stringify({ format: "codevalanche-local-ai-browse-installs/v1", installs: browseInstalls }))
const listed = browse.listCodevalancheDesktopLocalAiBrowseInstalls({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData })
const browseList = listed.map((spec: any) => ({ modelId: spec.modelId, tag: spec.tag, id: spec.id, label: browse.projectCodevalancheBrowseInstallAsCatalogModel(spec).label, sizeBytes: spec.sizeBytes, contextLength: spec.contextLength }))
const browseFind = ["creator-local:alpha.model:q8_0", "zeta.model:q4_k_m", "hf-alpha-model-q8_0", "nope", "bad"].map((ref) => ({ ref, found: browse.findCodevalancheDesktopLocalAiBrowseInstall(ref, { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData })?.tag ?? null }))

// ---------------------------------------------------------------- crash recovery verdicts
const recoveryCases = []
for (const script of [
  { reclamation: { ownership: { state: "undecidable", reason: "owner_liveness_unknown" }, reclaimed: false, spawnable: false, removalError: null, nextGeneration: null }, start: "ok" },
  { reclamation: { ownership: { state: "reclaimable", reason: "owner_pid_gone", spawnable: true }, reclaimed: true, spawnable: true, removalError: null, nextGeneration: 4 }, start: "ok" },
  { reclamation: { ownership: { state: "absent", reason: "no_lock" }, reclaimed: false, spawnable: true, removalError: null, nextGeneration: null }, start: "ok" },
  { reclamation: { ownership: { state: "absent", reason: "no_lock" }, reclaimed: false, spawnable: true, removalError: null, nextGeneration: null }, start: "The Rust engine control plane did not become ready." },
]) {
  const result = await managed.recoverCodevalancheManagedLocalEngineAfterCrash({
    reclaimStaleLock: async () => script.reclamation,
    isEndpointTrusted: async () => false,
    ensureEngineStarted: async () => { if (script.start !== "ok") throw new Error(script.start); return { available: true } },
  })
  recoveryCases.push({ script, result: { recovered: result.recovered, message: result.message, error: result.error, status: result.status } })
}

setEnv(baseEnv as Record<string, string>)
const document = {
  format: "fn3-engine-control-node/v1",
  node: process.version,
  exeCases, knobCases, diagnosticCases, llamaPortCases, chatTemplateCases, llamaIdentityCases,
  ownership, fingerprintCases, reclaims, markers,
  startCases, childEnv: { source: relMap(childEnvSource), outcome: childEnvOutcome, read: childEnvRead },
  browse: { browseInstalls, browseList, browseFind },
  recoveryCases,
}
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`)
fs.rmSync(scratch, { recursive: true, force: true })
console.log(`wrote ${path.relative(root, out)}`)
