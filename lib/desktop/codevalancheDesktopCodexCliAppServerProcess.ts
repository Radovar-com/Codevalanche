import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { createCodexAppServerShadowValidation } from "./codexAppServerAdapter.ts"
import { getActiveCodevalancheNativeProviderBinding } from "./codevalancheDesktopNativeRunTransport.ts"
import { spawnCodevalancheGuardedHarnessChild } from "./codevalancheUnixProcessGroupGuard.ts"
import { spawnAgentTurnJournalChild } from "./agentTurnDirectProcess.ts"
import type { CodevalancheNativeTurnCustodyRef } from "./codevalancheDesktopNativeRunTransport.ts"
import { createCodevalancheHarnessEnvironment } from "./codevalancheHarnessEnvironmentPolicy.ts"

import {
  createCodevalancheDesktopCodexCliApplyPatchShimInstaller,
  readCodevalancheDesktopCodexApplyPatchCodexHome,
  type CodevalancheDesktopCodexApplyPatchShimInstaller,
} from "./codevalancheDesktopCodexCliApplyPatchShim.ts"
import {
  terminateCodevalancheDesktopCodexCliAppServerTree,
} from "./codevalancheDesktopCodexCliProcessTree.ts"
import { sanitizeCodevalancheDesktopCodexRuntimeError } from "./codevalancheDesktopCodexRuntimeErrors.ts"
import type { CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliCliPin.ts"
import { inspectCodevalancheDesktopCodexCliNativeBinary, assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn, type CodevalancheDesktopCodexCliNativeBinarySnapshot } from "./codevalancheDesktopCodexCliNativeIdentity.ts"
import { isRecord } from "../isRecord.ts"

const MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024
const TERMINATION_TIMEOUT_MS = 2_500
const DIAGNOSTIC_REQUEST_METHODS: ReadonlySet<string> = new Set([
  "initialize", "account/login/start", "account/read", "account/rateLimits/read", "model/list", "permissionProfile/list",
  "skills/list", "config/read", "thread/start", "thread/resume", "thread/fork", "turn/start", "turn/interrupt",
])

/**
 * The named steps of spawn -> initialize -> discovery -> thread negotiation.
 *
 * A startup step is NOT a turn: it answers from the CLI's own local state (or,
 * for the cloud catalog, from one request), so "this step stopped answering"
 * is a statement the client can make, while "this turn is taking long" is not.
 * The name travels on the typed error so the failure says WHICH step expired
 * instead of reporting an unattributed timeout.
 */
export type CodevalancheDesktopCodexCliAppServerStartupPhase =
  | "initialize"
  | "account_login"
  | "account_read"
  | "model_discovery"
  | "permission_discovery"
  | "skills_discovery"
  | "thread_start"
  | "thread_resume"
  | "thread_fork"

export class CodevalancheDesktopCodexCliAppServerProcessError extends Error {
  readonly code:
    | "aborted"
    | "callback_failed"
    | "forbidden_message"
    | "invalid_output"
    | "process_failed"
    | "request_failed"
    | "timeout"
  readonly requestErrorKind: "thread_not_found" | "thread_busy" | null
  /** Bounded protocol facts only; never the server's message, data or request params. */
  readonly requestMethod: string | null
  readonly protocolErrorCode: number | null
  /** The startup step that expired, or null for every other failure. */
  readonly startupPhase: CodevalancheDesktopCodexCliAppServerStartupPhase | null

  constructor(
    code: CodevalancheDesktopCodexCliAppServerProcessError["code"],
    message: string,
    requestErrorKind: CodevalancheDesktopCodexCliAppServerProcessError["requestErrorKind"] = null,
    startupPhase: CodevalancheDesktopCodexCliAppServerStartupPhase | null = null,
    diagnostic: { method: string; errorCode: unknown } | null = null,
  ) {
    super(message)
    this.name = "CodevalancheDesktopCodexCliAppServerProcessError"
    this.code = code
    this.requestErrorKind = requestErrorKind
    this.startupPhase = startupPhase
    this.requestMethod = diagnostic ? (DIAGNOSTIC_REQUEST_METHODS.has(diagnostic.method) ? diagnostic.method : "other") : null
    const errorCode = diagnostic?.errorCode
    this.protocolErrorCode = typeof errorCode === "number" && Number.isSafeInteger(errorCode) ? errorCode : null
  }
}

export type CodevalancheDesktopCodexCliAppServerChild = {
  readonly nativeBinding?: Readonly<{ generation: string; operationId: string; runId: string; requestSha256?: string; processIdentity?: string }>
  readonly agentTurnCustody?: CodevalancheNativeTurnCustodyRef
  /** Opaque native-owned Job emptiness, never a PID/taskkill substitute. */
  stopOwned?: () => Promise<boolean>
  waitOwnedClosed?: () => Promise<boolean>
  readonly pid?: number
  readonly stdin: NodeJS.WritableStream
  readonly stdout: NodeJS.ReadableStream
  readonly stderr: NodeJS.ReadableStream
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: "error", listener: (error: unknown) => void): unknown
  on(event: "exit" | "close", listener: (code: number | null) => void): unknown
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  once(event: "error", listener: (error: Error) => void): unknown
  removeListener(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  removeListener(event: "error", listener: (error: Error) => void): unknown
}

export type CodevalancheDesktopCodexCliAppServerSpawn = (
  executablePath: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly detached: boolean
    readonly env: Readonly<Record<string, string>>
    readonly shell: false
    readonly stdio: ["pipe", "pipe", "pipe"]
    readonly windowsHide: true
  },
) => CodevalancheDesktopCodexCliAppServerChild

export type CodevalancheOwnedCliProcessFactory = (input: import("./codevalancheDesktopNativeRunTransport.ts").NativeProcessLaunch) => Promise<CodevalancheDesktopCodexCliAppServerChild>
export async function createCodevalancheDesktopCodexCliAppServerSession(
  input: ConstructorParameters<typeof CodevalancheDesktopCodexCliAppServerSession>[0] & { createOwnedProcess?: CodevalancheOwnedCliProcessFactory },
): Promise<CodevalancheDesktopCodexCliAppServerSession> {
  if (input.signal?.aborted) throw abortedError(input.signal)
  if (input.wholeSessionTimeoutMs !== undefined && (!Number.isSafeInteger(input.wholeSessionTimeoutMs) || input.wholeSessionTimeoutMs <= 0)) {
    throw new CodevalancheDesktopCodexCliAppServerProcessError("invalid_output", "Invalid metadata session deadline.")
  }
  const purpose = resolveSessionPurpose(input)
  input = { ...input, purpose, env: createCodevalancheHarnessEnvironment({ harness: "codex", source: input.env, credentialKeys: purpose === "run" ? Object.keys(input.env) : ["OPENAI_API_KEY", "CODEX_API_KEY"] }) }
  const trustedBinary = input.trustedRuntime ? await inspectCodevalancheDesktopCodexCliNativeBinary(input.trustedRuntime.executablePath, input.platform, input.trustedRuntime.sha256) : undefined
  if (input.trustedRuntime && (input.executablePath !== input.trustedRuntime.executablePath || trustedBinary?.sha256 !== input.trustedRuntime.sha256)) throw new Error("native_cli_identity_mismatch")
  const expectedNativeBinding = input.createOwnedProcess ? getActiveCodevalancheNativeProviderBinding() : undefined
  if (input.createOwnedProcess && (!expectedNativeBinding || (input.expectedRunId && input.expectedRunId !== expectedNativeBinding.runId))) {
    throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Native session run binding mismatch.")
  }
  if (trustedBinary) assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn(trustedBinary, input.platform)
  const child = input.createOwnedProcess ? await input.createOwnedProcess({ executablePath: input.executablePath,
    args: input.args, cwd: input.cwd, env: input.env, signal: input.signal }) : undefined
  return new CodevalancheDesktopCodexCliAppServerSession({ ...input, child, expectedNativeBinding, trustedBinary })
}

type CodevalancheDesktopCodexCliAppServerTermination = {
  readonly env: Readonly<Record<string, string>>
  readonly pid: number
  readonly platform: NodeJS.Platform
}

export type CodevalancheDesktopCodexCliTerminateAppServerTree = (
  input: CodevalancheDesktopCodexCliAppServerTermination,
) => boolean | Promise<boolean>

type PendingRequest = {
  readonly method: string
  readonly params: unknown
  readonly reject: (error: Error) => void
  readonly resolve: (result: unknown) => void
  timeout: ReturnType<typeof setTimeout> | null
}

// #73 for every harness: a detached Unix app-server leads its own group, so it is tracked to die with the sidecar.
const defaultSpawn: CodevalancheDesktopCodexCliAppServerSpawn = (executablePath, args, options) => (
  spawnAgentTurnJournalChild(executablePath,args,options) ?? spawnCodevalancheGuardedHarnessChild(executablePath, args, {
    ...options,
    env: options.env as NodeJS.ProcessEnv,
  }) as unknown as CodevalancheDesktopCodexCliAppServerChild
)

const defaultTerminateTree: CodevalancheDesktopCodexCliTerminateAppServerTree =
  terminateCodevalancheDesktopCodexCliAppServerTree

function resolveSessionPurpose(input: {
  purpose?: "metadata" | "run"
  wholeSessionTimeoutMs?: number
  installApplyPatchShim?: boolean
}): "metadata" | "run" {
  const purpose = input.purpose ?? (input.wholeSessionTimeoutMs === undefined ? "run" : "metadata")
  if (input.installApplyPatchShim === false && purpose !== "metadata") {
    throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Only metadata sessions may disable patch aliases.")
  }
  return purpose
}

export class CodevalancheDesktopCodexCliAppServerSession {
  #child: CodevalancheDesktopCodexCliAppServerChild
  private readonly env: Readonly<Record<string, string>>
  private readonly onFatal?: (error: CodevalancheDesktopCodexCliAppServerProcessError) => void
  private readonly onNotification: (method: string, params: unknown) => void
  private readonly onServerRequest?: (id: string | number, method: string, params: unknown) => void
  private readonly platform: NodeJS.Platform
  private readonly signal?: AbortSignal
  private readonly terminateTree: CodevalancheDesktopCodexCliTerminateAppServerTree
  private readonly shadowValidation: ReturnType<typeof createCodexAppServerShadowValidation>
  #purpose: "metadata" | "run"
  private readonly decoder = new StringDecoder("utf8")
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = ""
  /** An upper bound on `buffer`'s UTF-8 size, kept per chunk. */
  private bufferedBytesBound = 0
  private disposing = false
  private disposal: Promise<void> | null = null
  private failure: CodevalancheDesktopCodexCliAppServerProcessError | null = null
  private nextRequestId = 1
  private stderrBytes = 0
  private readonly stderrHash = createHash("sha256")
  private closed = false
  private readonly closeWaiters: Array<() => void> = []
  private termination: Promise<void> | null = null
  private unixGroupClosureConfirmed = false
  /**
   * ONE whole-session deadline for METADATA DISCOVERY only.
   *
   * `initialize`, `account/read` and `skills/list` were issued with
   * `timeoutMs: null`, so a Codex CLI that accepted the connection and then
   * never answered left the Studio permission/Activity surfaces on a loading
   * state with no bound at all (installed-EXE reproduction 3 in
   * docs/HANDOFF-EXE-DEEP-BUGHUNT-20260902.md, backlog item 10).
   *
   * It is deliberately a SESSION timer, not a per-request one: the discovery
   * sessions are short-lived and single-purpose, so "this whole discovery took
   * too long" is the honest bound, and one timer cannot accidentally be
   * inherited by an agent turn — the run provider constructs its session
   * WITHOUT this option, so a long native turn is never deadlined.
   */
  private wholeSessionTimeout: ReturnType<typeof setTimeout> | null = null

  /**
   * Windows `apply_patch` delivery, armed for EVERY Codex process this class
   * spawns or adopts — the local-engine turn, the cloud subscription turn, the
   * API-key turn and the metadata sessions all reach the CLI through here, so
   * one seam covers every route. See
   * `codevalancheDesktopCodexCliApplyPatchShim.ts` for what Codex 0.154.0
   * generates and why a colocated `.ps1` is the only placement that wins.
   */
  private readonly applyPatchShimInstaller: CodevalancheDesktopCodexApplyPatchShimInstaller

  constructor(input: {
    readonly child?: CodevalancheDesktopCodexCliAppServerChild
    readonly purpose?: "metadata" | "run"
    readonly expectedRunId?: string
    readonly expectedNativeBinding?: Readonly<{ generation: string; operationId: string; runId: string }>
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly executablePath: string
    readonly trustedRuntime?: CodevalancheDesktopCodexCliTrustedRuntime
    readonly trustedBinary?: CodevalancheDesktopCodexCliNativeBinarySnapshot
    readonly onFatal?: (error: CodevalancheDesktopCodexCliAppServerProcessError) => void
    readonly onNotification?: (method: string, params: unknown) => void
    readonly onServerRequest?: (id: string | number, method: string, params: unknown) => void
    /** S2 shadow validation: once per frame type the app-server validator disagreed with (a code, never content). */
    readonly onShadowValidationFailure?: (frameType: string) => void
    readonly platform: NodeJS.Platform
    readonly signal?: AbortSignal
    readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
    readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
    /**
     * Metadata-discovery only. Omitted (the default) means no session deadline,
     * which is the required behaviour for agent turns.
     */
    readonly wholeSessionTimeoutMs?: number
    /** A quota-only metadata session must not write patch aliases in its account home. */
    readonly installApplyPatchShim?: boolean
  }) {
    this.#purpose = resolveSessionPurpose(input)
    if (input.child?.nativeBinding) {
      const expected = input.expectedNativeBinding
      if (!expected || expected.generation !== input.child.nativeBinding.generation
        || expected.operationId !== input.child.nativeBinding.operationId || expected.runId !== input.child.nativeBinding.runId) {
        throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Native session run binding mismatch.")
      }
    } else if (input.expectedNativeBinding) {
      throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Native owned session required.")
    }
    this.env = createCodevalancheHarnessEnvironment({ harness: "codex", source: input.env, credentialKeys: this.#purpose === "run" ? Object.keys(input.env) : ["OPENAI_API_KEY", "CODEX_API_KEY"] })
    this.onFatal = input.onFatal
    this.onNotification = input.onNotification || (() => {})
    this.onServerRequest = input.onServerRequest
    this.shadowValidation = createCodexAppServerShadowValidation(input.onShadowValidationFailure)
    this.platform = input.platform
    this.signal = input.signal
    this.terminateTree = input.terminateProcessTree || defaultTerminateTree
    // Validated BEFORE the spawn: a rejected deadline must not leave a live
    // child behind, and the run path (which passes nothing) never reaches here.
    const wholeSessionTimeoutMs = input.wholeSessionTimeoutMs === undefined
      ? null
      : input.wholeSessionTimeoutMs
    if (
      wholeSessionTimeoutMs !== null
      && (!Number.isSafeInteger(wholeSessionTimeoutMs) || wholeSessionTimeoutMs <= 0)
    ) {
      throw new CodevalancheDesktopCodexCliAppServerProcessError(
        "invalid_output",
        "Codex CLI metadata discovery received an invalid whole-session deadline.",
      )
    }
    if (input.signal?.aborted) throw abortedError(input.signal)
    if (input.trustedBinary) assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn(input.trustedBinary, input.platform)
    try {
      this.#child = input.child ?? (input.spawnImpl || defaultSpawn)(input.executablePath, input.args, {
        cwd: input.cwd,
        detached: input.platform !== "win32",
        env: this.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch {
      throw processError()
    }
    // The CLI writes its `apply_patch` aliases while it starts, which is before
    // it answers `initialize` and therefore before any turn can call the tool.
    // Armed after the child exists and BEFORE the listeners, so a child that
    // closes immediately still finds an installer to stop. The first sweep runs
    // here for a CLI that is already up (an adopted native-owned process); every
    // later sweep is driven by the child's own first output.
    this.applyPatchShimInstaller = createCodevalancheDesktopCodexCliApplyPatchShimInstaller({
      codexHome: input.installApplyPatchShim === false ? null : readCodevalancheDesktopCodexApplyPatchCodexHome(this.env),
      executablePath: input.executablePath,
      platform: this.platform,
    })
    this.applyPatchShimInstaller.ensure()
    this.attachListeners()
    if (wholeSessionTimeoutMs !== null) {
      this.wholeSessionTimeout = setTimeout(() => this.fail(timeoutError()), wholeSessionTimeoutMs)
      this.wholeSessionTimeout?.unref?.()
    }
  }

  /**
   * `timeoutMs: null` stays the default and stays unbounded: that is what a
   * PRODUCTIVE turn needs, and nothing here may put a clock on one.
   *
   * `startupPhase` names a spawn/negotiation step. It is only a label — the
   * caller still supplies the deadline — but it is what turns "Codex CLI did
   * not answer" into "Codex CLI did not answer its initialize handshake", and
   * a phase expiry closes the process tree this session owns rather than
   * leaving an unreachable child behind.
   */
  request(
    method: string,
    params: unknown,
    timeoutMs: number | null = null,
    timeoutScope: "session" | "request" = "session",
    startupPhase: CodevalancheDesktopCodexCliAppServerStartupPhase | null = null,
  ): Promise<unknown> {
    // `config/read` is a read too: the permission picker names the mode Codex's own config sets (owner, 11 Oct 2026).
    // `windowsSandbox/*`: Codex's own Windows sandbox readiness and its one-time setup (Settings, 19 Oct 2026); neither starts a turn.
    if (this.#purpose === "metadata" && !["initialize", "account/read", "account/rateLimits/read", "model/list", "permissionProfile/list", "skills/list", "config/read", "windowsSandbox/readiness", "windowsSandbox/setupStart"].includes(method)) {
      return Promise.reject(new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Metadata sessions cannot dispatch work."))
    }
    if (!method || this.failure || this.disposing || this.closed) {
      return Promise.reject(this.failure || processError())
    }
    if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
      // A malformed budget must refuse the request, never degrade to "no
      // deadline" — that silent downgrade is the bug this lot exists to fix.
      return Promise.reject(new CodevalancheDesktopCodexCliAppServerProcessError(
        "invalid_output",
        "Codex CLI received an invalid request deadline.",
      ))
    }
    const id = this.nextRequestId++
    return new Promise<unknown>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | null = null
      const pending: PendingRequest = { method, params, reject, resolve, timeout }
      this.pending.set(id, pending)
      if (timeoutMs !== null) {
        timeout = setTimeout(() => {
          if (timeoutScope === "request") {
            // Delivery is uncertain; the native turn is still running. Keep
            // its request id until a late acknowledgement or session disposal
            // so the eventual response remains a valid protocol message.
            pending.timeout = null
            pending.reject(timeoutError(startupPhase, timeoutMs))
          } else {
            this.fail(timeoutError(startupPhase, timeoutMs))
          }
        }, timeoutMs)
        pending.timeout = timeout
      }
      try {
        this.#child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch {
        this.fail(processError())
      }
    })
  }

  notify(method: string): void {
    if (this.#purpose === "metadata" && method !== "initialized") throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Metadata sessions cannot dispatch work.")
    if (!method || this.failure || this.disposing || this.closed) throw this.failure || processError()
    try {
      this.#child.stdin.write(`${JSON.stringify({ method })}\n`)
    } catch {
      const error = processError()
      this.fail(error)
      throw error
    }
  }

  respond(id: string | number, result?: unknown, error?: unknown): void {
    if ((typeof id !== "string" && typeof id !== "number") || this.failure || this.disposing || this.closed) {
      throw this.failure || processError()
    }
    try {
      this.#child.stdin.write(`${JSON.stringify(error === undefined ? { id, result } : { id, error })}\n`)
    } catch {
      const failure = processError()
      this.fail(failure)
      throw failure
    }
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    // Publish the shared completion before teardown callbacks can re-enter.
    this.disposing = true
    this.disposal = Promise.resolve().then(() => this.disposeOnce())
    return this.disposal
  }

  private async disposeOnce(): Promise<void> {
    const failureBeforeDispose = this.failure
    this.applyPatchShimInstaller.stop()
    this.clearWholeSessionTimeout()
    this.signal?.removeEventListener("abort", this.handleAbort)
    if (this.failure) this.rejectPending(this.failure)
    else this.rejectPending(processError())
    await this.killTree()
    await this.waitForClose()
    if (!this.closed) {
      this.directKillChild()
      await this.waitForClose()
    }
    this.detachListeners()
    if (!this.readClosureConfirmed()) throw processError()
    if (this.#child.stopOwned && this.failure && this.failure !== failureBeforeDispose) throw this.failure
  }

  /** C6 pool: a request still awaiting its answer (a late steer acknowledgement) keeps the session from being kept. */
  hasPendingRequests(): boolean {
    return this.pending.size > 0
  }

  assertProtocolHealthy(): void {
    if (this.failure) throw this.failure
  }

  /** Actual session lifetime only; this grants neither native execution nor Projects authority. */
  isTransportCurrent(): boolean {
    return !this.failure && !this.disposing && !this.closed && !this.signal?.aborted
  }

  /**
   * F2: whether the process this session started was observed closed (for a
   * native-owned child: its Job confirmed empty). `dispose()` throws when it
   * was not; a run reads this to tell that from a protocol failure.
   */
  readClosureConfirmed(): boolean {
    return this.closed && (this.#child.waitOwnedClosed
      ? this.unixGroupClosureConfirmed
      : this.platform === "win32" || Boolean(this.#child.stopOwned) || this.unixGroupClosureConfirmed)
  }

  /** S2 shadow validation: per frame type, how many accepted frames the app-server validator disagreed with. */
  getProviderShadowValidationFailures() { return this.shadowValidation.failures() }

  /**
   * What the Windows `apply_patch` shim installer is watching for this session.
   * Observation only: nothing in the protocol path reads it.
   */
  readApplyPatchShimTarget(): Readonly<{ arg0Root: string | null; installed: boolean }> {
    return Object.freeze({
      arg0Root: this.applyPatchShimInstaller.arg0Root,
      installed: this.applyPatchShimInstaller.installed(),
    })
  }

  readStderrTelemetry(): Readonly<{ bytes: number; sha256: string }> {
    return Object.freeze({
      bytes: this.stderrBytes,
      sha256: this.stderrHash.copy().digest("hex"),
    })
  }

  private attachListeners(): void {
    this.#child.stdout.on("data", this.handleStdoutData)
    this.#child.stdout.on("end", this.handleStdoutEnd)
    this.#child.stdout.on("error", this.handleStreamError)
    this.#child.stderr.on("data", this.handleStderrData)
    this.#child.stderr.on("error", this.handleStreamError)
    this.#child.stdin.on("error", this.handleStreamError)
    this.#child.once("error", this.handleChildError)
    this.#child.once("close", this.handleClose)
    this.signal?.addEventListener("abort", this.handleAbort, { once: true })
  }

  private detachListeners(): void {
    this.#child.stdout.removeListener("data", this.handleStdoutData)
    this.#child.stdout.removeListener("end", this.handleStdoutEnd)
    this.#child.stdout.removeListener("error", this.handleStreamError)
    this.#child.stderr.removeListener("data", this.handleStderrData)
    this.#child.stderr.removeListener("error", this.handleStreamError)
    this.#child.stdin.removeListener("error", this.handleStreamError)
    this.#child.removeListener("error", this.handleChildError)
    this.#child.removeListener("close", this.handleClose)
    this.signal?.removeEventListener("abort", this.handleAbort)
  }

  private readonly handleAbort = () => this.fail(abortedError(this.signal))
  private readonly handleChildError = () => {
    if (!this.disposing) this.fail(processError())
  }
  private readonly handleStreamError = () => {
    if (!this.disposing) this.fail(processError())
  }
  private readonly handleStderrData = (chunk: Buffer | string) => {
    // Any output is proof the CLI finished the startup that creates its
    // `apply_patch` aliases; this is the sweep, and it is a no-op once done.
    this.applyPatchShimInstaller.ensure()
    const value = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    this.stderrBytes += value.byteLength
    this.stderrHash.update(value)
  }
  private readonly handleStdoutData = (chunk: Buffer | string) => {
    this.applyPatchShimInstaller.ensure()
    if (this.failure) return
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk)
    // Earlier text held no newline, so only the new text is searched and
    // measured: a multi-megabyte line arrives in many pipe chunks.
    const newlineInText = text.indexOf("\n")
    const newline = newlineInText < 0 ? -1 : this.buffer.length + newlineInText
    this.buffer += text
    if (newline < 0) {
      this.bufferedBytesBound += Buffer.byteLength(text, "utf8")
    } else {
      this.drainLines(newline)
      this.bufferedBytesBound = Buffer.byteLength(this.buffer, "utf8")
    }
    // Summing chunks can only overcount (a surrogate pair split across string
    // chunks), so the exact size decides.
    if (this.bufferedBytesBound > MAX_STDOUT_LINE_BYTES) {
      this.bufferedBytesBound = Buffer.byteLength(this.buffer, "utf8")
      if (this.bufferedBytesBound > MAX_STDOUT_LINE_BYTES) this.fail(oversizedOutputError())
    }
  }
  private readonly handleStdoutEnd = () => {
    if (this.failure) return
    this.buffer += this.decoder.end()
    this.drainLines()
    // JSONL requires a terminating LF. Disposal is part of the acceptance
    // boundary, so a child must not be able to hide a forbidden or malformed
    // final message by omitting LF while the intentional kill is in flight.
    if (this.buffer.trim()) this.fail(invalidOutputError())
  }
  private readonly handleClose = () => {
    this.closed = true
    this.applyPatchShimInstaller.stop()
    for (const resolve of this.closeWaiters.splice(0)) resolve()
    if (!this.disposing && !this.failure) this.fail(processError())
  }

  private drainLines(firstNewline = this.buffer.indexOf("\n")): void {
    let newline = firstNewline
    while (newline >= 0 && !this.failure) {
      if (Buffer.byteLength(this.buffer.slice(0, newline), "utf8") > MAX_STDOUT_LINE_BYTES) {
        this.fail(oversizedOutputError())
        return
      }
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "")
      this.buffer = this.buffer.slice(newline + 1)
      if (line.trim()) this.handleLine(line)
      newline = this.buffer.indexOf("\n")
    }
  }

  private handleLine(line: string): void {
    let message: unknown
    try { message = JSON.parse(line) } catch {
      this.fail(invalidOutputError())
      return
    }
    if (!isRecord(message)) {
      this.fail(invalidOutputError())
      return
    }
    this.shadowValidation.observe(message)
    if ("id" in message && "method" in message) {
      if ((typeof message.id !== "string" && typeof message.id !== "number") || typeof message.method !== "string") {
        this.fail(invalidOutputError())
        return
      }
      if (!this.onServerRequest) {
        this.fail(new CodevalancheDesktopCodexCliAppServerProcessError(
          "forbidden_message",
          "Codex CLI requested an interactive capability that this client did not declare.",
        ))
        return
      }
      try {
        this.onServerRequest(message.id, message.method, message.params)
      } catch (error) {
        this.fail(new CodevalancheDesktopCodexCliAppServerProcessError(
          "callback_failed",
          `Codevalanche's Codex CLI server-request handler failed: ${error instanceof Error ? error.message : String(error)}`,
        ))
      }
      return
    }
    if ("id" in message) {
      const id = message.id
      if (!Number.isSafeInteger(id) || !this.pending.has(id as number)) {
        this.fail(invalidOutputError())
        return
      }
      const pending = this.pending.get(id as number) as PendingRequest
      this.pending.delete(id as number)
      if (pending.timeout !== null) clearTimeout(pending.timeout)
      if (isRecord(message.error)) {
        pending.reject(new CodevalancheDesktopCodexCliAppServerProcessError(
          "request_failed",
          "Codex CLI could not establish its isolated session.",
          classifyCodevalancheDesktopCodexRequestError(pending, message.error),
          null,
          { method: pending.method, errorCode: message.error.code },
        ))
      } else if ("result" in message) {
        pending.resolve(message.result)
      } else {
        const error = invalidOutputError()
        pending.reject(error)
        this.fail(error)
      }
      return
    }
    if (typeof message.method !== "string" || !message.method) {
      this.fail(invalidOutputError())
      return
    }
    try {
      this.onNotification(message.method, message.params)
    } catch (error) {
      this.fail(new CodevalancheDesktopCodexCliAppServerProcessError(
        "callback_failed",
        `Codevalanche's Codex CLI event handler failed: ${error instanceof Error ? error.message : String(error)}`,
      ))
    }
  }

  private clearWholeSessionTimeout(): void {
    if (this.wholeSessionTimeout === null) return
    clearTimeout(this.wholeSessionTimeout)
    this.wholeSessionTimeout = null
  }

  private fail(error: CodevalancheDesktopCodexCliAppServerProcessError): void {
    if (this.failure) return
    this.clearWholeSessionTimeout()
    this.failure = error
    this.buffer = ""
    this.bufferedBytesBound = 0
    this.rejectPending(error)
    try { this.onFatal?.(error) } catch { /* failure is already authoritative */ }
    void this.killTree()
  }

  private rejectPending(error: CodevalancheDesktopCodexCliAppServerProcessError): void {
    for (const pending of this.pending.values()) {
      if (pending.timeout !== null) clearTimeout(pending.timeout)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private async killTree(): Promise<void> {
    // A detached Unix root can close while descendants still own its group.
    // Native-owned close already carries containment evidence from the broker.
    if (this.readClosureConfirmed()) return
    if (this.termination) return this.termination
    this.termination = (async () => {
      const pid = this.#child.pid
      let terminated = false
      if (this.#child.stopOwned) {
        try { terminated = await boundedBoolean(this.#child.stopOwned()) } catch { terminated = false }
        if (terminated && this.#child.waitOwnedClosed) {
          try { terminated = await boundedBoolean(this.#child.waitOwnedClosed()) } catch { terminated = false }
        }
      } else if (Number.isSafeInteger(pid) && (pid || 0) > 0) {
        try {
          terminated = await boundedBoolean(this.terminateTree({
            env: this.env,
            pid: pid as number,
            platform: this.platform,
          }))
        } catch { terminated = false }
      }
      this.unixGroupClosureConfirmed = terminated
      if (!terminated) this.directKillChild()
    })()
    return this.termination
  }

  private directKillChild(): void {
    try { this.#child.kill("SIGKILL") } catch { /* result is already failed closed */ }
  }

  private waitForClose(): Promise<void> {
    if (this.closed) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve()
      }
      const timeout = setTimeout(finish, TERMINATION_TIMEOUT_MS)
      timeout.unref?.()
      this.closeWaiters.push(finish)
    })
  }
}

function boundedBoolean(value: boolean | Promise<boolean>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (result: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
    const timeout = setTimeout(() => finish(false), TERMINATION_TIMEOUT_MS)
    timeout.unref?.()
    Promise.resolve(value).then(finish, () => finish(false))
  })
}

function abortedError(signal?: AbortSignal): CodevalancheDesktopCodexCliAppServerProcessError {
  const reason = sanitizeCodevalancheDesktopCodexRuntimeError(signal?.reason, {
    fallbackMessage: typeof signal?.reason === "string" && signal.reason.trim()
      ? signal.reason.trim()
      : "Codex CLI was cancelled.",
  })
  return new CodevalancheDesktopCodexCliAppServerProcessError("aborted", reason)
}

function oversizedOutputError(): CodevalancheDesktopCodexCliAppServerProcessError {
  return new CodevalancheDesktopCodexCliAppServerProcessError(
    "invalid_output",
    `Codex CLI stdout line exceeded the ${MAX_STDOUT_LINE_BYTES}-byte limit.`,
  )
}

function processError(): CodevalancheDesktopCodexCliAppServerProcessError {
  return new CodevalancheDesktopCodexCliAppServerProcessError(
    "process_failed",
    "Codex CLI could not run its isolated native process.",
  )
}

function invalidOutputError(): CodevalancheDesktopCodexCliAppServerProcessError {
  return new CodevalancheDesktopCodexCliAppServerProcessError(
    "invalid_output",
    "Codex CLI received invalid native protocol output.",
  )
}

function timeoutError(
  startupPhase: CodevalancheDesktopCodexCliAppServerStartupPhase | null = null,
  timeoutMs?: number,
): CodevalancheDesktopCodexCliAppServerProcessError {
  if (startupPhase === null) {
    return new CodevalancheDesktopCodexCliAppServerProcessError(
      "timeout",
      "Codex CLI did not answer before its metadata-discovery deadline.",
    )
  }
  return new CodevalancheDesktopCodexCliAppServerProcessError(
    "timeout",
    `Codex CLI did not answer its ${startupPhase} startup phase within ${timeoutMs} ms, `
    + "so Codevalanche closed the native process it had started.",
    null,
    startupPhase,
  )
}

function classifyCodevalancheDesktopCodexRequestError(
  request: Pick<PendingRequest, "method" | "params">,
  error: Record<string, unknown>,
): CodevalancheDesktopCodexCliAppServerProcessError["requestErrorKind"] {
  // #183: `thread/fork` names its source the same way a resume does.
  if ((request.method !== "thread/resume" && request.method !== "thread/fork") || !isRecord(request.params)) return null
  const threadId = typeof request.params.threadId === "string" ? request.params.threadId : ""
  if (!threadId || typeof error.message !== "string") return null
  if (error.code === -32600 && error.message === `thread ${threadId} already has an active writer`) {
    return "thread_busy"
  }
  return error.message === `no rollout found for thread id ${threadId}`
    ? "thread_not_found"
    : null
}
