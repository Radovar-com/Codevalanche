import { StringDecoder } from "node:string_decoder"
import { createCodevalancheHarnessEnvironment } from "../../lib/desktop/codevalancheHarnessEnvironmentPolicy.ts"
import { terminateCodevalancheDesktopCodexCliAppServerTree } from "./codevalancheDesktopCodexCliProcessTree.ts"
import { spawnCodevalancheBackgroundProcess } from "../../lib/desktop/platform/codevalancheBackgroundProcess.ts"
import { isRecord } from "../../lib/isRecord.ts"
import type { CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliIdentity.ts"
import { inspectCodevalancheDesktopCodexCliNativeBinary, assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn, type CodevalancheDesktopCodexCliNativeBinarySnapshot } from "./codevalancheDesktopCodexCliNativeIdentity.ts"
import { sanitizeCodevalancheDesktopCodexRuntimeError } from "./codevalancheDesktopCodexRuntimeErrors.ts"

/** The bounded session the Codex pack qualifier asks its questions through. The app's own
 * sessions live in Rust (codevalanche-codex-adapter); this one never starts a thread or a turn. */

const MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024
const TERMINATION_TIMEOUT_MS = 2_500
const METADATA_METHODS: ReadonlySet<string> = new Set(["initialize", "account/read", "model/list"])

export class CodevalancheDesktopCodexCliAppServerProcessError extends Error {
  readonly code:
    | "aborted"
    | "forbidden_message"
    | "invalid_output"
    | "process_failed"
    | "request_failed"
    | "timeout"
  /** Bounded protocol facts only; never the server's message, data or request params. */
  readonly requestMethod: string | null
  readonly protocolErrorCode: number | null

  constructor(
    code: CodevalancheDesktopCodexCliAppServerProcessError["code"],
    message: string,
    diagnostic: { method: string; errorCode: unknown } | null = null,
  ) {
    super(message)
    this.name = "CodevalancheDesktopCodexCliAppServerProcessError"
    this.code = code
    this.requestMethod = diagnostic ? (METADATA_METHODS.has(diagnostic.method) ? diagnostic.method : "other") : null
    const errorCode = diagnostic?.errorCode
    this.protocolErrorCode = typeof errorCode === "number" && Number.isSafeInteger(errorCode) ? errorCode : null
  }
}

export type CodevalancheDesktopCodexCliAppServerChild = {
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

type SessionInput = {
  readonly child?: CodevalancheDesktopCodexCliAppServerChild
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly executablePath: string
  readonly onFatal?: (error: CodevalancheDesktopCodexCliAppServerProcessError) => void
  readonly platform: NodeJS.Platform
  readonly signal?: AbortSignal
  readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
  readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
  readonly trustedBinary?: CodevalancheDesktopCodexCliNativeBinarySnapshot
  /** One bound for the whole session, so an answer that never comes cannot hold the qualifier. */
  readonly wholeSessionTimeoutMs?: number
}

export async function createCodevalancheDesktopCodexCliAppServerSession(
  input: Omit<SessionInput, "trustedBinary"> & { readonly trustedRuntime: CodevalancheDesktopCodexCliTrustedRuntime },
): Promise<CodevalancheDesktopCodexCliAppServerSession> {
  if (input.signal?.aborted) throw abortedError(input.signal)
  const { trustedRuntime, ...session } = input
  const trustedBinary = await inspectCodevalancheDesktopCodexCliNativeBinary(trustedRuntime.executablePath, input.platform, trustedRuntime.sha256)
  if (input.executablePath !== trustedRuntime.executablePath || trustedBinary.sha256 !== trustedRuntime.sha256) throw new Error("native_cli_identity_mismatch")
  return new CodevalancheDesktopCodexCliAppServerSession({ ...session, trustedBinary })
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
  readonly reject: (error: Error) => void
  readonly resolve: (result: unknown) => void
}

// Detached on Unix, so that its whole group can be ended.
const defaultSpawn: CodevalancheDesktopCodexCliAppServerSpawn = (executablePath, args, options) => (
  spawnCodevalancheBackgroundProcess(executablePath, args, {
    ...options,
    env: options.env as NodeJS.ProcessEnv,
  }) as unknown as CodevalancheDesktopCodexCliAppServerChild
)

export class CodevalancheDesktopCodexCliAppServerSession {
  #child: CodevalancheDesktopCodexCliAppServerChild
  private readonly env: Readonly<Record<string, string>>
  private readonly onFatal?: (error: CodevalancheDesktopCodexCliAppServerProcessError) => void
  private readonly platform: NodeJS.Platform
  private readonly signal?: AbortSignal
  private readonly terminateTree: CodevalancheDesktopCodexCliTerminateAppServerTree
  private readonly decoder = new StringDecoder("utf8")
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = ""
  /** An upper bound on `buffer`'s UTF-8 size, kept per chunk. */
  private bufferedBytesBound = 0
  private disposing = false
  private disposal: Promise<void> | null = null
  private failure: CodevalancheDesktopCodexCliAppServerProcessError | null = null
  private nextRequestId = 1
  private closed = false
  private readonly closeWaiters: Array<() => void> = []
  private termination: Promise<void> | null = null
  private unixGroupClosureConfirmed = false
  private wholeSessionTimeout: ReturnType<typeof setTimeout> | null = null

  constructor(input: SessionInput) {
    this.env = createCodevalancheHarnessEnvironment({ harness: "codex", source: input.env, credentialKeys: ["OPENAI_API_KEY", "CODEX_API_KEY"] })
    this.onFatal = input.onFatal
    this.platform = input.platform
    this.signal = input.signal
    this.terminateTree = input.terminateProcessTree || terminateCodevalancheDesktopCodexCliAppServerTree
    // Validated BEFORE the spawn: a rejected deadline must not leave a live child behind.
    const wholeSessionTimeoutMs = input.wholeSessionTimeoutMs ?? null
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
    this.attachListeners()
    if (wholeSessionTimeoutMs !== null) {
      this.wholeSessionTimeout = setTimeout(() => this.fail(timeoutError()), wholeSessionTimeoutMs)
      this.wholeSessionTimeout?.unref?.()
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (!METADATA_METHODS.has(method)) {
      return Promise.reject(new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Metadata sessions cannot dispatch work."))
    }
    if (this.failure || this.disposing || this.closed) return Promise.reject(this.failure || processError())
    const id = this.nextRequestId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { method, reject, resolve })
      try {
        this.#child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch {
        this.fail(processError())
      }
    })
  }

  notify(method: string): void {
    if (method !== "initialized") throw new CodevalancheDesktopCodexCliAppServerProcessError("forbidden_message", "Metadata sessions cannot dispatch work.")
    if (this.failure || this.disposing || this.closed) throw this.failure || processError()
    try {
      this.#child.stdin.write(`${JSON.stringify({ method })}\n`)
    } catch {
      const error = processError()
      this.fail(error)
      throw error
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
  }

  /** Whether this session's process, and on Unix its whole group, was seen to end. `dispose()` throws when it was not. */
  readClosureConfirmed(): boolean {
    return this.closed && (this.platform === "win32" || this.unixGroupClosureConfirmed)
  }

  private attachListeners(): void {
    this.#child.stdout.on("data", this.handleStdoutData)
    this.#child.stdout.on("end", this.handleStdoutEnd)
    this.#child.stdout.on("error", this.handleStreamError)
    this.#child.stderr.on("data", this.ignoreStderr)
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
    this.#child.stderr.removeListener("data", this.ignoreStderr)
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
  // Read, so that the CLI never waits on a full pipe; its words are not evidence.
  private readonly ignoreStderr = () => {}
  private readonly handleStdoutData = (chunk: Buffer | string) => {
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
    if ("id" in message && "method" in message) {
      if ((typeof message.id !== "string" && typeof message.id !== "number") || typeof message.method !== "string") {
        this.fail(invalidOutputError())
        return
      }
      this.fail(new CodevalancheDesktopCodexCliAppServerProcessError(
        "forbidden_message",
        "Codex CLI requested an interactive capability that this client did not declare.",
      ))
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
      if (isRecord(message.error)) {
        pending.reject(new CodevalancheDesktopCodexCliAppServerProcessError(
          "request_failed",
          "Codex CLI could not establish its isolated session.",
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
    // A notification answers no question of ours.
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
    // The listener is told after the kill began, so nothing it throws can stop it.
    void this.killTree()
    this.onFatal?.(error)
  }

  private rejectPending(error: CodevalancheDesktopCodexCliAppServerProcessError): void {
    for (const pending of this.pending.values()) {
      pending.reject(error)
    }
    this.pending.clear()
  }

  private async killTree(): Promise<void> {
    // A detached Unix root can close while descendants still own its group.
    if (this.readClosureConfirmed()) return
    if (this.termination) return this.termination
    this.termination = (async () => {
      const pid = this.#child.pid
      let terminated = false
      if (Number.isSafeInteger(pid) && (pid || 0) > 0) {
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

  /** `false` when the child could not be signalled; the closure check stays the only verdict. */
  private directKillChild(): boolean {
    try { return this.#child.kill("SIGKILL") } catch { return false }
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

function timeoutError(): CodevalancheDesktopCodexCliAppServerProcessError {
  return new CodevalancheDesktopCodexCliAppServerProcessError(
    "timeout",
    "Codex CLI did not answer before its metadata-discovery deadline.",
  )
}
