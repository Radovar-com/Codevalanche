import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { connect, type Socket } from "node:net"
import { PassThrough } from "node:stream"
import os from "node:os"
import path from "node:path"

const repoRoot = process.cwd()
const rustBuilder = path.join(repoRoot, "scripts", "build-codevalanche-process-supervisor-rust.mjs")
const rustSourcePath = path.join(repoRoot, "desktop", "native", "rust", "process-supervisor", "src", "main.rs")
const require = createRequire(import.meta.url)
const receiptModule = require(
  "../../lib/desktop/codevalancheDesktopProcessSupervisorReceipt.cjs",
) as Readonly<Record<string, unknown>>
const readPreparedReceipt = receiptModule.readCodevalancheDesktopProcessSupervisorPreparedReceipt as (
  value: unknown,
) => Readonly<Record<string, unknown>> | null
const readCleanupReceipt = receiptModule.readCodevalancheDesktopProcessSupervisorCleanupReceipt as (
  value: unknown,
) => Readonly<Record<string, unknown>> | null

const prebuiltHelperPath = process.env.CODEVALANCHE_NATIVE_SUPERVISOR_EXE ?? null
const prebuiltReceiptPath = process.env.CODEVALANCHE_NATIVE_SUPERVISOR_BUILD_RECEIPT ?? null
const prebuiltRequested = prebuiltHelperPath !== null || prebuiltReceiptPath !== null

export const fixturePath = path.join(repoRoot, "tests", "fixtures", "windows-process-supervisor-fixture.mjs")
export const nativeSupervisorImplementation = "native_rust"

export interface NativeBuild {
  readonly artifactRoot: null
  readonly helper: string
  readonly receipt: Readonly<Record<string, unknown>>
  readonly root: string
}

export interface Capability {
  readonly hash: string
  readonly header: string
}

export interface NativeRunResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
  readonly stdout: string
  readonly preparedFrame: string
  readonly prepared: Readonly<Record<string, unknown>>
}

export interface LaunchedNative {
  readonly build: NativeBuild
  readonly cap: Capability
  readonly child: ChildProcessWithoutNullStreams
  readonly control: PassThrough
  readonly closed: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>
  readonly cleanup: Promise<Readonly<{ frame: string; receipt: Readonly<Record<string, unknown>> }>>
  readonly prepared: Promise<Readonly<{ frame: string; receipt: Readonly<Record<string, unknown>> }>>
  readonly stderr: () => string
  readonly stdout: () => string
}

function fileSha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

export function capability(): Capability {
  const nonce = randomBytes(32)
  return {
    hash: createHash("sha256").update(nonce).digest("hex"),
    header: `CODEVALANCHE-SUPERVISOR/3 ${nonce.toString("base64")}\n`,
  }
}

export function buildNativeSupervisor(): NativeBuild {
  if (prebuiltRequested) return loadPrebuiltNativeSupervisor()
  assert.equal(process.platform, "win32")
  assert.equal(process.arch, "x64")
  const cargo = process.env.CODEVALANCHE_RUST_CARGO
  const result = spawnSync(process.execPath, [rustBuilder, "--profile", "release", ...(cargo ? ["--cargo", cargo] : [])], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const receipt = JSON.parse(String(result.stdout ?? "")) as Readonly<Record<string, unknown>>
  const helper = realpathSync(String(receipt.executablePath))
  validateBuildReceipt(receipt, helper)
  return createBuild(helper, receipt)
}

function createBuild(helper: string, receipt: Readonly<Record<string, unknown>>): NativeBuild {
  return {
    artifactRoot: null,
    helper,
    receipt,
    root: realpathSync(mkdtempSync(path.join(os.tmpdir(), "codevalanche-native-supervisor-runtime-"))),
  }
}

function validateBuildReceipt(receipt: Readonly<Record<string, unknown>>, helper: string): void {
  assert.deepEqual(Object.keys(receipt).sort(), [
    "commandSha256", "compilerPath", "compilerSha256", "compilerVersion", "evidenceClass",
    "executablePath", "executableSha256", "machine", "schema", "sdkVersion", "sourcePath", "sourceSha256",
  ].sort())
  assert.equal(receipt.schema, "codevalanche.process-supervisor.native-build@1")
  assert.equal(receipt.evidenceClass, "CI_MSVC_CANDIDATE")
  assert.equal(receipt.machine, "x64")
  assert.equal(realpathSync(String(receipt.executablePath)), helper)
  assert.equal(receipt.executableSha256, fileSha256(helper))
  assert.equal(realpathSync(String(receipt.sourcePath)), realpathSync(rustSourcePath))
  assert.equal(receipt.sourceSha256, fileSha256(rustSourcePath))
  const compiler = realpathSync(String(receipt.compilerPath))
  assert.equal(path.basename(compiler).toLowerCase(), "rustc.exe")
  assert.equal(receipt.compilerSha256, fileSha256(compiler))
}

function loadPrebuiltNativeSupervisor(): NativeBuild {
  assert.equal(process.platform, "win32")
  assert.equal(process.arch, "x64")
  assert.ok(prebuiltHelperPath && prebuiltReceiptPath, "prebuilt helper and receipt must be supplied together")
  const helper = realpathSync(prebuiltHelperPath)
  const receiptBytes = readFileSync(realpathSync(prebuiltReceiptPath))
  assert.ok(receiptBytes.byteLength > 0 && receiptBytes.byteLength <= 64 * 1024)
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Readonly<Record<string, unknown>>
  assert.equal(receiptBytes.toString("utf8"), `${JSON.stringify(receipt)}\n`)
  validateBuildReceipt(receipt, helper)
  return createBuild(helper, receipt)
}

export function cleanupNativeBuild(build: NativeBuild | null): void {
  if (!build) return
  rmSync(build.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

function helperArgs(
  build: NativeBuild,
  cwd: string,
  target: string,
  targetArgs: readonly string[],
  cap: Capability,
  controlPipe: string,
  parentPid: number,
): string[] {
  return [
    "--protocol", "3",
    "--parent-pid", String(parentPid),
    "--control-client-pid", String(process.pid),
    "--control-pipe", controlPipe,
    "--capability-sha256", cap.hash,
    "--source-sha256", String(build.receipt.sourceSha256),
    "--containment", "job",
    "--target-stdin", "null",
    "--network-policy", "inherited",
    "--cwd", cwd,
    "--", target,
    ...targetArgs,
  ]
}

type ControlPrefix = "CODEVALANCHE-SUPERVISOR-PREPARED/3 " | "CODEVALANCHE-SUPERVISOR-CLEANUP/3 "

function parseControlFrame(
  buffer: string,
  prefix: ControlPrefix,
): Readonly<{ frame: string; receipt: Readonly<Record<string, unknown>> }> | null {
  const start = buffer.indexOf(prefix)
  if (start < 0) return null
  const end = buffer.indexOf("\n", start)
  if (end < 0) return null
  const frame = buffer.slice(start, end + 1)
  assert.equal(frame.includes("\r"), false)
  assert.ok(Buffer.byteLength(frame, "utf8") <= 32 * 1024)
  let value: unknown
  try {
    value = JSON.parse(frame.slice(prefix.length, -1)) as unknown
  } catch {
    throw new Error(prefix.includes("PREPARED")
      ? "native_prepared_frame_json_invalid"
      : "native_cleanup_frame_json_invalid")
  }
  const receipt = prefix.includes("PREPARED") ? readPreparedReceipt(value) : readCleanupReceipt(value)
  if (receipt === null) {
    throw new Error(prefix.includes("PREPARED")
      ? "native_prepared_receipt_invalid"
      : "native_cleanup_receipt_invalid")
  }
  return { frame, receipt }
}

function observeControlFrame(
  read: () => string,
  prefix: ControlPrefix,
  transportSettled: () => boolean,
  childExited: () => boolean,
  diagnostics: () => string,
  timeoutMs = 45_000,
): Promise<Readonly<{ frame: string; receipt: Readonly<Record<string, unknown>> }>> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      const parsed = parseControlFrame(read(), prefix)
      if (parsed) return resolve(parsed)
      if (childExited() && transportSettled()) {
        return reject(new Error(`${prefix.includes("PREPARED")
          ? "native_prepared_frame_unavailable"
          : "native_cleanup_frame_unavailable"}\n${diagnostics()}`))
      }
      if (Date.now() >= deadline) {
        return reject(new Error(prefix.includes("PREPARED")
          ? "native_prepared_frame_timeout"
          : "native_cleanup_frame_timeout"))
      }
      setTimeout(poll, 20)
    }
    poll()
  })
}

function inheritedEnvironmentPacket(): Buffer {
  const foldAsciiEnvironmentName = (value: string) => value.replace(/[A-Z]/g, (character) => character.toLowerCase())
  const names = Object.keys(process.env)
    .filter((name) => process.env[name] !== undefined)
    .sort((left, right) => {
      const foldedLeft = foldAsciiEnvironmentName(left)
      const foldedRight = foldAsciiEnvironmentName(right)
      return foldedLeft < foldedRight ? -1 : foldedLeft > foldedRight ? 1 : 0
    })
  return Buffer.from(`${names.map((name) => `${name}=${process.env[name]}`).join("\0")}\0\0`, "utf16le")
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.once("error", (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once("close", (code, signal) => {
      clearTimeout(timeout)
      if (timedOut) reject(new Error("native helper exit timeout"))
      else resolve({ code, signal })
    })
  })
}

export function launchNative(
  build: NativeBuild,
  cwd: string,
  target: string,
  targetArgs: readonly string[],
  exitTimeoutMs = 10_000,
  inputCapability: Capability = capability(),
  parentPid = process.pid,
): LaunchedNative {
  const cap = inputCapability
  const controlPipe = `\\\\.\\pipe\\Codevalanche.ProcessSupervisor.${randomBytes(16).toString("hex")}`
  const child = spawn(build.helper, helperArgs(build, cwd, target, targetArgs, cap, controlPipe, parentPid), {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  let stdout = ""
  let stderr = ""
  let childExited = false
  child.once("close", () => { childExited = true })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => { stdout += chunk })
  child.stderr.on("data", (chunk: string) => { stderr += chunk })

  const control = new PassThrough()
  let controlSocket: Socket | null = null
  let controlOutput = ""
  let controlSettled = false
  control.on("data", (chunk: Buffer) => {
    if (controlSocket === null) throw new Error("native control write before connection")
    controlSocket.write(chunk)
  })
  control.once("end", () => controlSocket?.end())

  void (async () => {
    await waitFor(
      () => stderr.includes(
        `CODEVALANCHE-SUPERVISOR-CONTROL-READY/3 ${createHash("sha256").update(controlPipe).digest("hex")}\n`,
      ),
      `native job control listener did not become ready\n${stderr}`,
    )
    const socket = connect(controlPipe)
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
    })
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => { controlOutput += chunk })
    const markSettled = () => { controlSettled = true }
    socket.once("end", markSettled)
    socket.once("close", markSettled)
    socket.once("error", markSettled)
    controlSocket = socket
    socket.write(cap.header)
    const environment = inheritedEnvironmentPacket()
    socket.write(
      `CODEVALANCHE-SUPERVISOR-ENV/3 ${environment.byteLength} ${createHash("sha256").update(environment).digest("hex")}\n`,
    )
    socket.write(environment)
  })().catch((error) => control.destroy(error))

  const closed = waitForExit(child, exitTimeoutMs)
  const prepared = observeControlFrame(
    () => controlOutput,
    "CODEVALANCHE-SUPERVISOR-PREPARED/3 ",
    () => controlSettled,
    () => childExited,
    () => `stdout:\n${stdout}\nstderr:\n${stderr}\ncontrol:\n${controlOutput}`,
  )
  const cleanup = observeControlFrame(
    () => controlOutput,
    "CODEVALANCHE-SUPERVISOR-CLEANUP/3 ",
    () => controlSettled,
    () => childExited,
    () => `stdout:\n${stdout}\nstderr:\n${stderr}\ncontrol:\n${controlOutput}`,
  )
  void closed.catch(() => {})
  void prepared.catch(() => {})
  void cleanup.catch(() => {})
  return {
    build,
    cap,
    child,
    control,
    closed,
    cleanup,
    prepared,
    stderr: () => stderr,
    stdout: () => stdout,
  }
}

export async function authorizeNative(
  live: LaunchedNative,
): Promise<Readonly<{ frame: string; receipt: Readonly<Record<string, unknown>> }>> {
  const prepared = await live.prepared
  assert.equal(prepared.receipt.protocol, 3)
  assert.equal(prepared.receipt.implementation, nativeSupervisorImplementation)
  assert.equal(prepared.receipt.state, "prepared")
  assert.equal(prepared.receipt.phase, "prepared")
  assert.equal(prepared.receipt.nonceSha256, live.cap.hash)
  assert.equal(prepared.receipt.sourceSha256, live.build.receipt.sourceSha256)
  assert.equal(prepared.receipt.helperSha256, fileSha256(live.build.helper))
  assert.equal(prepared.frame, `CODEVALANCHE-SUPERVISOR-PREPARED/3 ${JSON.stringify(prepared.receipt)}\n`)
  const preparedHash = createHash("sha256").update(Buffer.from(prepared.frame, "utf8")).digest("hex")
  live.control.write(`CODEVALANCHE-SUPERVISOR-RESUME/3 ${live.cap.hash} ${preparedHash}\n`)
  return prepared
}

export async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function attestPidExited(pid: number, label: string): Promise<void> {
  await waitFor(() => !isPidAlive(pid), `${label}: pid ${pid} remained alive`)
}

export async function runAuthorizedNative(
  build: NativeBuild,
  cwd: string,
  target: string,
  targetArgs: readonly string[],
): Promise<NativeRunResult> {
  const live = launchNative(build, cwd, target, targetArgs)
  const prepared = await authorizeNative(live)
  const result = await live.closed
  return {
    ...result,
    stdout: live.stdout(),
    stderr: live.stderr(),
    preparedFrame: prepared.frame,
    prepared: prepared.receipt,
  }
}
