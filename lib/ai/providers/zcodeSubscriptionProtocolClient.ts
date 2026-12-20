import type { ChildProcessWithoutNullStreams } from "node:child_process"
import path from "node:path"
import type { CodevalancheDesktopCodexCliAppServerChild } from "../../desktop/codevalancheDesktopCodexCliAppServerProcess.ts"
import { spawnCodevalancheGuardedHarnessChild } from "../../desktop/codevalancheUnixProcessGroupGuard.ts"

import {
  appendExternalAgentDiagnosticTail,
  createExternalAgentDiagnosticTail,
} from "../../agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { resolveCodevalancheWindowsJobLauncher } from "../../runtime/codevalancheWindowsJobLauncher.ts"
import {
  buildCodevalancheZCodeSubscriptionSafeEnv,
  type CodevalancheZCodeProtocolClient,
  type CodevalancheZCodeSubscriptionInstallation,
} from "./zcodeSubscriptionContract.ts"
import { isRecord } from "../../isRecord.ts"

/**
 * Where ZCode 0.16.9 looks for the personal provider config under a given data
 * base dir. The writer (the native adapter) and the launch plan both resolve it
 * here so they cannot drift apart.
 */
export function resolveCodevalancheZCodePersonalProviderConfigPath(dataBaseDir: string): string {
  return path.join(dataBaseDir, ".zcode", "v2", "provider_config.json")
}

export const CODEVALANCHE_ZCODE_PROTOCOL_MAX_BUFFER_BYTES = 8 * 1024 * 1024
const CODEVALANCHE_ZCODE_PROTOCOL_MAX_REQUEST_BYTES = 16 * 1024 * 1024
const CODEVALANCHE_ZCODE_PROTOCOL_MAX_PENDING_REQUESTS = 4
const CODEVALANCHE_ZCODE_PROTOCOL_SETUP_TIMEOUT_MS = 30_000
const CODEVALANCHE_ZCODE_PROTOCOL_CLEANUP_TIMEOUT_MS = 2_500
const CODEVALANCHE_ZCODE_PROTOCOL_GRACEFUL_STOP_TIMEOUT_MS = 1_500

const ZCODE_PROTOCOL_METHODS = new Set([
  "workspace/generateText",
  // Removed from ZCode 0.16.9 (-32601 Method not found). The native session
  // adapter no longer sends it; the legacy workspace/* text-model path in
  // zcodeSubscriptionRuntime.ts still does, so the allowlist keeps it and the
  // server, not this client, is the one that says it is gone.
  "workspace/updateProviderRegistry",
])

/**
 * Handshake requests, not work. A turn has no deadline - that is the product's
 * rule and Cancel is what a hung child is for - but these are calls ZCode
 * answers immediately or not at all, and before this every one of them could
 * hang a run forever. `workspace/generateText` is deliberately absent: it is
 * inference.
 */
const ZCODE_PROTOCOL_REQUEST_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  // create/resume open SQLite and may run store migrations.
  "session/create": 60_000,
  "session/resume": 60_000,
  "session/read": 30_000,
  "session/subscribe": 30_000,
  // send is acknowledged immediately; the turn itself runs in the background.
  "session/send": 30_000,
  "session/setModel": 15_000,
  "session/setMode": 15_000,
  "session/setThoughtLevel": 15_000,
  "session/close": 15_000,
  "session/stop": 10_000,
}

const ZCODE_PROTOCOL_STDERR_TAIL_LINES = 64
const ZCODE_PROTOCOL_STDERR_TAIL_BYTES = 16 * 1024

export class CodevalancheZCodeProtocolRequestError extends Error {
  readonly rpcCode: number
  readonly data!: unknown
  /**
   * ZCode's own sentence for this refusal. Non-enumerable for the same reason
   * as `data`: a child-controlled string must not ride along into logs or
   * serialized errors on its own. A caller that wants it reads it deliberately
   * and redacts it with that run's credential first.
   */
  readonly rpcMessage!: string
  readonly method!: string

  constructor(input: { rpcCode: number; message: string; data: unknown; method?: string }) {
    super("zcode_protocol_request_failed")
    this.name = "CodevalancheZCodeProtocolRequestError"
    this.rpcCode = input.rpcCode
    for (const [key, value] of [["data", input.data], ["rpcMessage", input.message], ["method", input.method ?? ""]] as const) {
      Object.defineProperty(this, key, {
        configurable: false,
        enumerable: false,
        value,
        writable: false,
      })
    }
  }
}

type CodevalancheZCodeProtocolSpawnOptions = {
  readonly cwd: string
  readonly detached?: boolean
  readonly env: NodeJS.ProcessEnv
  readonly shell: false
  readonly stdio: ["pipe", "pipe", "pipe"]
  readonly windowsHide: true
}

type CodevalancheZCodeProtocolSpawn = (
  executablePath: string,
  args: readonly string[],
  options: CodevalancheZCodeProtocolSpawnOptions,
) => ChildProcessWithoutNullStreams

export type CodevalancheZCodeProtocolClientDependencies = {
  readonly ownedChild?: CodevalancheDesktopCodexCliAppServerChild
  readonly nativeSession?: boolean
  readonly nativeStorage?: { readonly root: string; readonly database: string }
  readonly onNotification?: (method: string, params: unknown) => void
  readonly onServerRequest?: (id: string | number, method: string, params: unknown) => void
  readonly onFailure?: (error: Error) => void
  readonly cleanupTimeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly onCleanupFailure?: (error: Error) => void
  readonly platform?: NodeJS.Platform
  readonly setupTimeoutMs?: number
  /** Test seam: caps every per-method handshake timeout. */
  readonly requestTimeoutCeilingMs?: number
  /** Test seam: how long stdin EOF is given before the tree kill. */
  readonly gracefulStopTimeoutMs?: number
  readonly spawnImpl?: CodevalancheZCodeProtocolSpawn
}

export function createCodevalancheZCodeProtocolClient(input: {
  installation: CodevalancheZCodeSubscriptionInstallation
  workspacePath: string
  signal?: AbortSignal
}, dependencies: CodevalancheZCodeProtocolClientDependencies = {}): CodevalancheZCodeProtocolClient {
  return new SpawnedCodevalancheZCodeProtocolClient(input, dependencies)
}

type ZCodeProtocolReplyWaiter = {
  readonly method?: string
  readonly reject: (error: Error) => void
  readonly resolve: (value: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

export type CodevalancheZCodeNativeProtocolClient = CodevalancheZCodeProtocolClient & {
  respond(id: string | number, result?: unknown, error?: {code:number;message:string}): void
  /** Bounded, already-redacted tail of the child's stderr; optional so test doubles need not model it. */
  stderrTailText?(): string
}
export function createCodevalancheZCodeNativeProtocolClient(input: Parameters<typeof createCodevalancheZCodeProtocolClient>[0], dependencies: CodevalancheZCodeProtocolClientDependencies): CodevalancheZCodeNativeProtocolClient {
  return new SpawnedCodevalancheZCodeProtocolClient(input,{...dependencies,nativeSession:true})
}

class SpawnedCodevalancheZCodeProtocolClient implements CodevalancheZCodeProtocolClient {
  private readonly child: CodevalancheDesktopCodexCliAppServerChild
  private readonly cleanupTimeoutMs: number
  private readonly exitPromise: Promise<void>
  private readonly onCleanupFailure: (error: Error) => void
  private readonly pending = new Map<number, ZCodeProtocolReplyWaiter>()
  private readonly platform: NodeJS.Platform
  private readonly setupTimeoutMs: number
  private readonly signal?: AbortSignal
  private readonly nativeSession: boolean
  private readonly onNotification?: CodevalancheZCodeProtocolClientDependencies["onNotification"]
  private readonly onServerRequest?: CodevalancheZCodeProtocolClientDependencies["onServerRequest"]
  private readonly onFailure?: CodevalancheZCodeProtocolClientDependencies["onFailure"]
  private readonly stderrDiagnostic = createExternalAgentDiagnosticTail(ZCODE_PROTOCOL_STDERR_TAIL_BYTES)
  private readonly requestTimeoutCeilingMs: number
  private readonly gracefulStopTimeoutMs: number
  private buffer = ""
  private cleanupEscalated = false
  private closed = false
  private disposePromise: Promise<void> | null = null
  private disposed = false
  private nextId = 1
  private protocolFailure: Error | null = null
  private resolveExit!: () => void
  private terminationPromise: Promise<boolean> | null = null

  constructor(input: {
    installation: CodevalancheZCodeSubscriptionInstallation
    workspacePath: string
    signal?: AbortSignal
  }, dependencies: CodevalancheZCodeProtocolClientDependencies) {
    this.signal = input.signal
    this.nativeSession = dependencies.nativeSession === true
    this.onNotification = dependencies.onNotification
    this.onServerRequest = dependencies.onServerRequest
    this.onFailure = dependencies.onFailure
    this.platform = dependencies.platform ?? process.platform
    this.cleanupTimeoutMs = normalizeCleanupTimeout(dependencies.cleanupTimeoutMs)
    this.setupTimeoutMs = normalizeSetupTimeout(dependencies.setupTimeoutMs)
    // Tests inject a small ceiling instead of waiting out a real handshake
    // budget; production leaves the per-method table as written.
    this.requestTimeoutCeilingMs = normalizeRequestTimeoutCeiling(dependencies.requestTimeoutCeilingMs)
    this.gracefulStopTimeoutMs = normalizeGracefulStopTimeout(dependencies.gracefulStopTimeoutMs)
    this.onCleanupFailure = dependencies.onCleanupFailure ?? reportOwnedProcessCleanupFailure
    throwIfAborted(input.signal)

    const env = dependencies.env ?? process.env
    const launch = resolveZCodeLaunchPlan(input, env, this.platform, Boolean(dependencies.ownedChild))
    applyZCodeNativeStorageEnv(launch.options.env, input.installation, dependencies.nativeStorage)
    const spawnImpl = dependencies.spawnImpl ?? defaultSpawn
    try {
      this.child = dependencies.ownedChild ?? spawnImpl(launch.executablePath, launch.args, launch.options)
    } catch {
      throw new Error("zcode_protocol_process_spawn_failed")
    }
    this.exitPromise = new Promise<void>((resolve) => { this.resolveExit = resolve })
    this.child.stdout.setEncoding("utf8")
    this.child.stdout.on("data", this.onStdout)
    this.child.stderr.on("data", this.onStderr)
    this.child.once("error", this.onProcessError)
    this.child.once("close", this.onClose)
    if (input.signal?.aborted) this.onAbort()
    else input.signal?.addEventListener("abort", this.onAbort, { once: true })
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.protocolFailure) return Promise.reject(this.protocolFailure)
    if (this.closed || this.disposed) return Promise.reject(new Error("zcode_protocol_closed"))
    if (!ZCODE_PROTOCOL_METHODS.has(method) && !(this.nativeSession && ["session/create","session/resume","session/read","session/subscribe","session/send","session/stop","session/close","session/setModel","session/setMode","session/setThoughtLevel"].includes(method))) {
      return Promise.reject(new Error("zcode_protocol_method_forbidden"))
    }
    if (this.pending.size >= CODEVALANCHE_ZCODE_PROTOCOL_MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error("zcode_protocol_pending_limit_exceeded"))
    }
    const id = this.nextId++
    let line: string
    try {
      line = `${JSON.stringify({ id: String(id), method, params })}\n`
    } catch {
      return Promise.reject(new Error("zcode_protocol_request_not_serializable"))
    }
    if (Buffer.byteLength(line) > CODEVALANCHE_ZCODE_PROTOCOL_MAX_REQUEST_BYTES) {
      return Promise.reject(new Error("zcode_protocol_request_too_large"))
    }

    return new Promise((resolve, reject) => {
      const pending: ZCodeProtocolReplyWaiter = { method, resolve, reject }
      if (method === "workspace/updateProviderRegistry") {
        pending.timer = setTimeout(() => {
          this.failClosed(new Error("zcode_protocol_setup_timeout"))
        }, this.setupTimeoutMs)
        pending.timer.unref?.()
      } else if (ZCODE_PROTOCOL_REQUEST_TIMEOUTS_MS[method] !== undefined) {
        // Only this request fails: a slow handshake call is not proof that the
        // process is unusable, and the caller's own refusal names the method.
        pending.timer = setTimeout(() => {
          if (this.takePending(id)) reject(new Error(`zcode_protocol_request_timeout:${method}`))
        }, Math.min(ZCODE_PROTOCOL_REQUEST_TIMEOUTS_MS[method], this.requestTimeoutCeilingMs))
        pending.timer.unref?.()
      }
      this.pending.set(id, pending)
      try {
        this.child.stdin.write(line, (error) => {
          if (error) this.failClosed(new Error("zcode_protocol_write_failed"))
        })
      } catch {
        this.failClosed(new Error("zcode_protocol_write_failed"))
      }
    })
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce()
    return this.disposePromise
  }

  respond(id: string | number, result?: unknown, error?: {code:number;message:string}): void {
    if (!this.nativeSession || this.closed || this.disposed) return
    this.child.stdin.write(`${JSON.stringify(error ? {id,error} : {id,result})}\n`, error => {
      if(error) this.failClosed(new Error("zcode_protocol_write_failed"))
    })
  }

  private async disposeOnce(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.signal?.removeEventListener("abort", this.onAbort)
    this.rejectPending(new Error("zcode_protocol_disposed"))
    const cleanupConfirmed = this.closed || await this.terminate()
    this.child.stdout.removeListener("data", this.onStdout)
    this.child.stderr.removeListener("data", this.onStderr)
    if (!cleanupConfirmed) {
      const error = new Error("zcode_protocol_process_tree_cleanup_failed")
      this.escalateCleanupFailure(error)
      throw error
    }
  }

  private readonly onAbort = () => {
    this.failClosed(asAbortError(this.signal))
  }

  private readonly onProcessError = () => {
    this.failClosed(this.describe("zcode_protocol_process_failed"))
  }

  private readonly onClose = () => {
    if (this.closed) return
    this.closed = true
    this.resolveExit()
    if (!this.disposed && !this.protocolFailure) {
      const error = this.describe("zcode_protocol_process_closed")
      this.rejectPending(error)
      this.onFailure?.(error)
    }
  }

  /**
   * ZCode states a fatal startup cause on stderr and then exits - a missing
   * built-in provider config, a store migration that could not run - and
   * dropping it turned every one of those into `zcode_protocol_process_closed`
   * with nothing behind it. The tail is bounded on both lines and bytes and
   * redacted on the way in; the caller redacts it again with that run's own
   * credential before it reaches anyone.
   */
  private readonly onStderr = (chunk: unknown) => {
    this.stderrDiagnostic.append(chunk)
  }

  /** The bounded, redacted tail; empty string when the child said nothing. */
  stderrTailText(): string {
    const lines = this.stderrDiagnostic.text().split(/\r?\n/).filter(line => line.trim())
      .slice(-ZCODE_PROTOCOL_STDERR_TAIL_LINES).map(line => line.length > 2_000 ? `${line.slice(0, 2_000)}…` : line)
    while (lines.join("\n").length > ZCODE_PROTOCOL_STDERR_TAIL_BYTES && lines.length > 1) lines.shift()
    return lines.join("\n").trim()
  }

  private describe(code: string): Error {
    return new Error(appendExternalAgentDiagnosticTail(code, this.stderrTailText()))
  }

  private readonly onStdout = (chunk: string) => {
    if (this.disposed || this.protocolFailure) return
    if (
      Buffer.byteLength(this.buffer) + Buffer.byteLength(chunk)
      > CODEVALANCHE_ZCODE_PROTOCOL_MAX_BUFFER_BYTES
    ) {
      this.failClosed(new Error("zcode_protocol_output_too_large"))
      return
    }
    this.buffer += chunk
    let newline = this.buffer.indexOf("\n")
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line && !this.handleLine(line)) return
      newline = this.buffer.indexOf("\n")
    }
  }

  private handleLine(line: string): boolean {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.failClosed(new Error("zcode_protocol_invalid_json"))
      return false
    }
    if (!isRecord(message)) return true
    if ("method" in message && "id" in message) {
      if (this.nativeSession && this.onServerRequest && typeof message.method === "string" && (typeof message.id === "string" || typeof message.id === "number")) {
        try { this.onServerRequest(message.id,message.method,message.params) } catch { this.failClosed(new Error("zcode_protocol_client_handler_failed")); return false }
        return true
      }
      this.failClosed(new Error("zcode_protocol_forbidden_client_request"))
      return false
    }
    if (!("id" in message)) {
      if (typeof message.method === "string") {
        try { this.onNotification?.(message.method,message.params) } catch { this.failClosed(new Error("zcode_protocol_notification_handler_failed")); return false }
      }
      return true
    }
    const idText = String(message.id)
    if (!/^[1-9]\d*$/.test(idText)) {
      this.failClosed(new Error("zcode_protocol_invalid_response_id"))
      return false
    }
    const id = Number(idText)
    if (!Number.isSafeInteger(id)) {
      this.failClosed(new Error("zcode_protocol_invalid_response_id"))
      return false
    }
    const pending = this.takePending(id)
    if (!pending) return true
    if (isRecord(message.error)) {
      pending.reject(new CodevalancheZCodeProtocolRequestError({
        rpcCode: Number(message.error.code) || -32000,
        message: typeof message.error.message === "string"
          ? message.error.message
          : "ZCode protocol request failed.",
        data: message.error.data,
        method: pending.method,
      }))
      return true
    }
    if (!("result" in message)) {
      const error = new Error("zcode_protocol_invalid_response")
      pending.reject(error)
      this.failClosed(error)
      return false
    }
    pending.resolve(message.result)
    return true
  }

  private failClosed(error: Error): void {
    if (this.protocolFailure) return
    this.protocolFailure = error
    this.onFailure?.(error)
    this.rejectPending(error)
    void this.terminate()
  }

  private takePending(id: number): ZCodeProtocolReplyWaiter | undefined {
    const pending = this.pending.get(id)
    if (!pending) return undefined
    this.pending.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    return pending
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private terminate(): Promise<boolean> {
    if (this.closed) return Promise.resolve(true)
    this.terminationPromise ??= (async () => {
      // ZCode's documented normal exit for `app-server` is stdin EOF; its own
      // host closes stdin, waits, and only then kills the tree. Killing first
      // left this task's session store to be reopened by the next resume
      // without a clean close. The kill is still authoritative - it just is not
      // the first move any more.
      //
      // Two cases skip the wait: a user who pressed Cancel should not be made
      // to watch a goodbye, and a process that already broke the protocol has
      // not earned one.
      const graceful = !this.signal?.aborted && !this.protocolFailure
      const graceMs = graceful ? Math.min(this.gracefulStopTimeoutMs, this.cleanupTimeoutMs) : 0
      try { this.child.stdin.end() } catch { /* already gone; the kill below is authoritative */ }
      if (graceMs > 0 && await waitForExit(this.exitPromise, graceMs)) return true
      if (this.child.stopOwned) return await this.child.stopOwned() && await this.child.waitOwnedClosed?.() === true
      if (this.platform === "win32") {
        directKill(this.child)
      } else {
        const pid = this.child.pid
        let groupKillRequested = false
        if (Number.isInteger(pid) && Number(pid) > 0) {
          try {
            process.kill(-Number(pid), "SIGKILL")
            groupKillRequested = true
          } catch {
            groupKillRequested = false
          }
        }
        if (!groupKillRequested) directKill(this.child)
      }
      return await waitForExit(this.exitPromise, this.cleanupTimeoutMs)
    })()
    return this.terminationPromise
  }

  private escalateCleanupFailure(error: Error): void {
    if (this.cleanupEscalated) return
    this.cleanupEscalated = true
    try {
      this.onCleanupFailure(error)
    } catch {
      // The fixed cleanup failure still propagates to the caller.
    }
  }
}

/**
 * Everything that decides which files this ZCode sees. Four of these five
 * variables are the difference between a task that reads and writes its own
 * data and one that reads the owner's real ZCode profile:
 *
 * - ZCODE_DATA_BASE_DIR moves the CLI's data root, and with it the PERSONAL
 *   provider config, off `homedir()`. Without it the app-server loads the
 *   owner's own `~/.zcode/v2/provider_config.json` and whatever keys are in it.
 * - ZCODE_PERSONAL_PROVIDER_CONFIG_FILE names this task's provider file, which
 *   the adapter writes for the run and removes after it.
 * - ZCODE_BUILTIN_PROVIDER_CONFIG_FILE names the CLI's OWN catalogue. It is not
 *   optional: the CLI cannot find it in the installed desktop layout, and
 *   without it the app-server exits during startup having answered nothing.
 *   ZCode refuses a config pair with only one of these two set, so they are
 *   written together or not at all.
 * - ZCODE_STORAGE_DIR and ZCODE_SESSION_DB_PATH keep the session store inside
 *   the task's own home; the CLI still reads both on 0.16.9.
 */
function applyZCodeNativeStorageEnv(
  env: NodeJS.ProcessEnv,
  installation: CodevalancheZCodeSubscriptionInstallation,
  nativeStorage: { readonly root: string; readonly database: string } | undefined,
): void {
  if (!nativeStorage) return
  if (!path.isAbsolute(nativeStorage.root) || !path.isAbsolute(nativeStorage.database)) {
    throw new Error("zcode_protocol_storage_path_invalid")
  }
  const builtinProviderConfigPath = installation.builtinProviderConfigPath
  if (!builtinProviderConfigPath || !path.isAbsolute(builtinProviderConfigPath)) {
    throw new Error("zcode_protocol_builtin_provider_config_required")
  }
  env.ZCODE_STORAGE_DIR = nativeStorage.root
  env.ZCODE_SESSION_DB_PATH = nativeStorage.database
  env.ZCODE_DATA_BASE_DIR = nativeStorage.root
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinProviderConfigPath
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = resolveCodevalancheZCodePersonalProviderConfigPath(nativeStorage.root)
}

function resolveZCodeLaunchPlan(
  input: {
    readonly installation: CodevalancheZCodeSubscriptionInstallation
    readonly workspacePath: string
  },
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  owned = false,
): {
  readonly executablePath: string
  readonly args: readonly string[]
  readonly options: CodevalancheZCodeProtocolSpawnOptions
} {
  if (
    !path.isAbsolute(input.installation.nodeExecutable)
    || !path.isAbsolute(input.installation.bundlePath)
    || !path.isAbsolute(input.workspacePath)
  ) throw new Error("zcode_protocol_launch_path_invalid")

  const safeEnv = buildCodevalancheZCodeSubscriptionSafeEnv(env) as NodeJS.ProcessEnv
  if (platform === "win32" && !owned) {
    const launcher = resolveCodevalancheWindowsJobLauncher(env)
    if (!launcher.ok) throw new Error(`zcode_job_launcher_${launcher.reason}`)
    return {
      executablePath: launcher.executablePath,
      args: [
        "--cwd",
        input.workspacePath,
        "--",
        input.installation.nodeExecutable,
        input.installation.bundlePath,
        "app-server",
      ],
      options: {
        cwd: input.workspacePath,
        env: safeEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    }
  }
  return {
    executablePath: input.installation.nodeExecutable,
    args: [input.installation.bundlePath, "app-server"],
    options: {
      cwd: input.workspacePath,
      detached: true,
      env: safeEnv,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  }
}

function normalizeCleanupTimeout(value: number | undefined): number {
  if (value === undefined) return CODEVALANCHE_ZCODE_PROTOCOL_CLEANUP_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value < 10 || value > CODEVALANCHE_ZCODE_PROTOCOL_CLEANUP_TIMEOUT_MS) {
    throw new Error("zcode_protocol_cleanup_timeout_invalid")
  }
  return value
}

function normalizeRequestTimeoutCeiling(value: number | undefined): number {
  if (value === undefined) return Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("zcode_protocol_request_timeout_invalid")
  return value
}

function normalizeGracefulStopTimeout(value: number | undefined): number {
  if (value === undefined) return CODEVALANCHE_ZCODE_PROTOCOL_GRACEFUL_STOP_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("zcode_protocol_graceful_stop_timeout_invalid")
  return value
}

function normalizeSetupTimeout(value: number | undefined): number {
  if (value === undefined) return CODEVALANCHE_ZCODE_PROTOCOL_SETUP_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value < 10 || value > CODEVALANCHE_ZCODE_PROTOCOL_SETUP_TIMEOUT_MS) {
    throw new Error("zcode_protocol_setup_timeout_invalid")
  }
  return value
}

// #73 for every harness: the detached Unix app-server leads its own group (Stop ends it with
// `kill(-pid)`), so it is tracked to die with the sidecar as well.
const defaultSpawn: CodevalancheZCodeProtocolSpawn = (executablePath, args, options) => (
  spawnCodevalancheGuardedHarnessChild(executablePath, args, options) as ChildProcessWithoutNullStreams
)

function directKill(child: CodevalancheDesktopCodexCliAppServerChild): void {
  try {
    child.kill("SIGKILL")
  } catch {
    // Exit confirmation, not kill() return value, is authoritative.
  }
}

async function waitForExit(exitPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      exitPromise.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs)
        timeout.unref?.()
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function reportOwnedProcessCleanupFailure(): void {
  // This module runs inside the shared sidecar. Its child ownership does not
  // authorize stopping that parent or another provider's active tasks.
  process.stderr.write("[codevalanche-zcode] owned process-tree cleanup unconfirmed; the affected request failed\n")
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw asAbortError(signal)
}

function asAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error && reason.name === "AbortError") return reason
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === "string" && reason
      ? reason
      : "codevalanche_desktop_cancelled_by_user"
  return new DOMException(message, "AbortError")
}

