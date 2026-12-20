import { getEnvironment } from '../config/environment.ts'
/**
 * A node-pty-shaped client for the Rust ConPTY host (`codevalanche-pty-host.exe`).
 *
 * ALTITUDE: this module is a drop-in for node-pty's lifecycle surface
 * the Electron `pty-runtime.cjs` consumed (deleted with the shell) —
 * `spawn(exe, args, {name, cols, rows, cwd, env, useConpty})` returning
 * `{pid, onData, onExit, write, resize, kill}`. Everything above that handle
 * (redaction, replay offsets, transcripts, ownership, process-tree sweeps)
 * lives in the runtime and applies unchanged to a Rust-fed handle; nothing of
 * it is duplicated here.
 *
 * ENVIRONMENT LAW: the child receives EXACTLY `options.env`, carried through
 * the protocol's `env` field as explicit `(name, value)` pairs. When no env is
 * given the child gets an EMPTY environment — never a `process.env` spread.
 * The Rust host enforces the same rule on its side (an explicit environment
 * block, never `lpEnvironment = NULL`), so a session cannot inherit Codevalanche's
 * provider credentials from either half of the seam.
 *
 * One host process per spawn: `kill()` (or host exit) ends exactly one
 * session, and the host's kernel job containment collects the shell tree even
 * when no cleanup code runs. The host is spawned with Codevalanche's environment on
 * purpose — the HOST needs a working PATH; the boundary being defended is the
 * session's environment, declared above.
 */

import { createCodevalancheNativeStdioLineFramer } from "./codevalancheNativeStdioTransport.ts"
import { spawn as spawnHostProcess, type ChildProcessByStdio } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

/**
 * The wire version this client speaks; the handshake is an exact match.
 * `codevalanche_pty_protocol::PTY_PROTOCOL_VERSION` owns it and the Tauri
 * authority keeps a third copy; tests/codevalanche-pty-protocol-version-pin.test.mts
 * reads all three from source and fails when one moves alone.
 */
export const PTY_PROTOCOL_VERSION = 3

export const CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE_ENV = "CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE"
const CODEVALANCHE_DESKTOP_RUST_PTY_OUTPUT_INVALID_BASE64 = "codevalanche_desktop_rust_pty_output_invalid_base64"
const CODEVALANCHE_DESKTOP_RUST_PTY_HOST_FRAME_INVALID = "codevalanche_desktop_rust_pty_host_frame_invalid"

/**
 * Cargo names the binary bare everywhere except Windows -- the same suffix its
 * sibling clients (hardware, downloader) already resolve. Hardcoding `.exe`
 * here made the host look unfindable on macOS, which reports as "unavailable"
 * and hides the real answer: the binary exists and refuses, because it is built
 * on ConPTY and has no Unix implementation yet.
 */

class CodevalancheDesktopRustPtyHostUnavailableError extends Error {
  readonly code = "codevalanche_desktop_rust_pty_host_unavailable"
  readonly candidates: readonly string[]
  constructor(candidates: readonly string[]) {
    super(
      "the Rust PTY host binary was not found. Candidates checked, in order: " +
        `${candidates.join("; ")}. ` +
        `Set ${CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE_ENV} to the executable, or build it with ` +
        "`cargo build --release` in desktop/native/rust/pty-host. Refused rather than " +
        "falling back: a run that silently swapped implementations would be reported as " +
        "measuring one it never used.",
    )
    this.candidates = candidates
  }
}

/** The host emitted something outside its typed NDJSON frame contract. */
class CodevalancheDesktopRustPtyHostFrameInvalidError extends Error {
  readonly code = CODEVALANCHE_DESKTOP_RUST_PTY_HOST_FRAME_INVALID

  constructor() {
    super(CODEVALANCHE_DESKTOP_RUST_PTY_HOST_FRAME_INVALID)
    this.name = "CodevalancheDesktopRustPtyHostFrameInvalidError"
  }
}

/**
 * Reads one complete host NDJSON line. Exported so real-host witnesses grade
 * the exact production boundary instead of carrying a more-permissive parser.
 */
export function readCodevalancheDesktopRustPtyHostFrame(line: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new CodevalancheDesktopRustPtyHostFrameInvalidError()
  }
  if (
    parsed === null
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || typeof (parsed as Record<string, unknown>).type !== "string"
    || ((parsed as Record<string, unknown>).type as string).trim().length === 0
  ) {
    throw new CodevalancheDesktopRustPtyHostFrameInvalidError()
  }
  return parsed as Record<string, unknown>
}

/**
 * Resolves the host executable: explicit env override, then the packaged
 * location, then the repo build. The refusal lists every candidate so the
 * error is actionable without a debugger.
 */
export function resolveCodevalancheDesktopRustPtyHostExecutable(
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
  options: { readonly platform?: NodeJS.Platform; readonly resourcesPath?: string; readonly repositoryRoot?: string } = {},
): string {
  const binaryName = codevalancheDesktopPlatform(options.platform).executableName("codevalanche-pty-host")
  const candidates: string[] = []
  const explicit = env[CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE_ENV]
  if (explicit !== undefined && explicit.trim().length > 0) candidates.push(explicit.trim())
  const resourcesPath = options.resourcesPath ?? (process as { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
    candidates.push(path.join(resourcesPath, "native", binaryName))
  }
  candidates.push(path.resolve(options.repositoryRoot ?? process.cwd(), "desktop", "native", "rust", "pty-host", "target", "release", binaryName))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new CodevalancheDesktopRustPtyHostUnavailableError(candidates)
}

/** The option bag pty-runtime passes to `spawn` — node-pty's shape. */
export interface CodevalancheDesktopRustPtySpawnOptions {
  readonly name?: string
  readonly cols?: number
  readonly rows?: number
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly useConpty?: boolean
}

interface CodevalancheDesktopRustPtyExitEvent {
  readonly exitCode: number | null
  readonly signal: number | null
}

/** The correlated outcome for a Rust-only control operation. */
interface CodevalancheDesktopRustPtyOperationResult {
  readonly id: number
  readonly operation: "resize" | "interrupt" | "terminate"
  /** For `terminate`: how many foreground processes the host actually killed. */
  readonly terminated?: number
  readonly ok: boolean
  readonly code: string | null
}

/** A host frame was malformed and was refused before it reached the terminal. */
interface CodevalancheDesktopRustPtyProtocolErrorEvent {
  readonly code: typeof CODEVALANCHE_DESKTOP_RUST_PTY_OUTPUT_INVALID_BASE64 | "host_frame_oversize"
  readonly frameType: "output" | "host"
}

/** The node-pty lifecycle surface plus Rust-only operation/protocol receipts. */
export interface CodevalancheDesktopRustPtyHandle {
  readonly pid: number
  onData(handler: (data: string) => void): void
  onExit(handler: (event: CodevalancheDesktopRustPtyExitEvent) => void): void
  onOperationResult(handler: (result: CodevalancheDesktopRustPtyOperationResult) => void): void
  onProtocolError(handler: (error: CodevalancheDesktopRustPtyProtocolErrorEvent) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  interrupt(): void
  /**
   * The escalation behind Ctrl+C: kills the foreground command tree and keeps
   * the shell. For the one case `interrupt` cannot answer — a command that has
   * made itself immune to its own console.
   */
  terminate(): void
  kill(): void
}

export interface CodevalancheDesktopRustPtyModuleOptions {
  /** Override for tests. Defaults to `resolveCodevalancheDesktopRustPtyHostExecutable()`. */
  readonly executable?: string
  /**
   * Override for the fake host the conformance corpus drives this client
   * against. It once also drove a CommonJS leaf port of the same protocol so the
   * bytes each wrote could be compared; that leaf was deleted on 2026-09-02 as
   * duplicate-with-Rust, and the Rust PTY authority is the second implementation
   * now. The injection point stays because comparing frames through a real
   * process hides a difference inside whatever the host tolerates. Defaults to
   * `child_process.spawn`.
   */
  readonly spawnHostProcess?: typeof spawnHostProcess
}

interface PendingOperation {
  readonly kind: "write" | "resize" | "interrupt" | "terminate"
  readonly data?: string
  readonly cols?: number
  readonly rows?: number
}

function decodeStrictOutputBase64(encoded: string): Buffer | null {
  // The host's encoder emits canonical padded RFC 4648 base64. Accepting Node's
  // permissive decoder here would turn corruption into a quiet missing span.
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) return null
  const decoded = Buffer.from(encoded, "base64")
  return decoded.toString("base64") === encoded ? decoded : null
}

/**
 * The exact `(name, value)` list the protocol will carry. Only own string
 * values are forwarded; `undefined` entries (legal in `process.env`'s type)
 * are dropped rather than stringified into `"undefined"`.
 */
function environmentEntries(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  if (!env) return entries
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") entries.push([name, value])
  }
  return entries
}

/**
 * Builds the node-pty-shaped module. `spawn` throws the typed unavailable
 * error when no binary exists — refusal at the seam, before any session state.
 */
export function createCodevalancheDesktopRustPtyModule(
  moduleOptions: CodevalancheDesktopRustPtyModuleOptions = {},
): { spawn(file: string, args: readonly string[], options?: CodevalancheDesktopRustPtySpawnOptions): CodevalancheDesktopRustPtyHandle } {
  const spawnHost = moduleOptions.spawnHostProcess ?? spawnHostProcess
  return {
    spawn(file, args, options = {}) {
      const executable = moduleOptions.executable ?? resolveCodevalancheDesktopRustPtyHostExecutable()

      const child: ChildProcessByStdio<Writable, Readable, null> = spawnHost(executable, [], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      })

      const decoder = new StringDecoder("utf8")
      const dataHandlers: Array<(data: string) => void> = []
      const exitHandlers: Array<(event: CodevalancheDesktopRustPtyExitEvent) => void> = []
      const operationResultHandlers: Array<(result: CodevalancheDesktopRustPtyOperationResult) => void> = []
      const protocolErrorHandlers: Array<(error: CodevalancheDesktopRustPtyProtocolErrorEvent) => void> = []
      const pendingOperations: PendingOperation[] = []
      const pendingOperationResults = new Map<number, CodevalancheDesktopRustPtyOperationResult["operation"]>()
      let sessionId: string | null = null
      let pid = 0
      let nextMessageId = 2
      let killed = false
      let exitDelivered = false
      let decoderFinished = false

      const send = (message: Record<string, unknown>): void => {
        if (!child.stdin.writable) return
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`)
        } catch {
          // The host is gone; its exit handler owns the announcement.
        }
      }

      const deliverDecodedTail = (): void => {
        if (decoderFinished) return
        decoderFinished = true
        const tail = decoder.end()
        if (tail.length > 0) for (const handler of dataHandlers) handler(tail)
      }

      const deliverOperationResult = (
        id: unknown,
        ok: boolean,
        code: string | null,
        terminated?: number,
      ): void => {
        if (typeof id !== "number") return
        const operation = pendingOperationResults.get(id)
        if (!operation) return
        pendingOperationResults.delete(id)
        const result: CodevalancheDesktopRustPtyOperationResult = terminated === undefined
          ? { id, operation, ok, code }
          : { id, operation, ok, code, terminated }
        for (const handler of operationResultHandlers) handler(result)
      }

      const refusePendingOperationResults = (code: string): void => {
        for (const id of [...pendingOperationResults.keys()]) {
          deliverOperationResult(id, false, code)
        }
      }

      const deliverProtocolError = (error: CodevalancheDesktopRustPtyProtocolErrorEvent): void => {
        for (const handler of protocolErrorHandlers) handler(error)
      }

      const deliverExit = (event: CodevalancheDesktopRustPtyExitEvent): void => {
        if (exitDelivered) return
        deliverDecodedTail()
        refusePendingOperationResults("host_ended")
        exitDelivered = true
        for (const handler of exitHandlers) handler(event)
      }

      const teardownHost = (): void => {
        try {
          child.stdin.end()
        } catch {
          // Already gone.
        }
        // stdin EOF is the protocol's shutdown; the kernel job is the backstop
        // for a host that ignores it. The timer never keeps the process alive.
        const failsafe = setTimeout(() => {
          try {
            child.kill()
          } catch {
            // Already gone.
          }
        }, 3000)
        if (typeof failsafe.unref === "function") failsafe.unref()
      }

      const flushPendingOperations = (): void => {
        if (sessionId === null) return
        while (pendingOperations.length > 0) {
          const operation = pendingOperations.shift() as PendingOperation
          if (operation.kind === "write") {
            send({
              type: "write",
              id: nextMessageId++,
              sessionId,
              dataBase64: Buffer.from(operation.data ?? "", "utf8").toString("base64"),
            })
          } else if (operation.kind === "resize") {
            const id = nextMessageId++
            pendingOperationResults.set(id, "resize")
            send({
              type: "resize",
              id,
              sessionId,
              cols: operation.cols,
              rows: operation.rows,
            })
          } else if (operation.kind === "interrupt") {
            const id = nextMessageId++
            pendingOperationResults.set(id, "interrupt")
            send({ type: "interrupt", id, sessionId })
          } else {
            const id = nextMessageId++
            pendingOperationResults.set(id, "terminate")
            send({ type: "terminate", id, sessionId })
          }
        }
      }

      const handleFrame = (frame: Record<string, unknown>): void => {
        switch (frame.type) {
          case "opened":
            sessionId = String(frame.sessionId)
            pid = typeof frame.pid === "number" ? frame.pid : 0
            flushPendingOperations()
            return
          case "output": {
            const encoded = typeof frame.dataBase64 === "string" ? frame.dataBase64 : ""
            const bytes = decodeStrictOutputBase64(encoded)
            if (bytes === null) {
              deliverProtocolError({
                code: CODEVALANCHE_DESKTOP_RUST_PTY_OUTPUT_INVALID_BASE64,
                frameType: "output",
              })
              deliverExit({ exitCode: null, signal: null })
              teardownHost()
              return
            }
            const text = decoder.write(bytes)
            if (text.length > 0) for (const handler of dataHandlers) handler(text)
            return
          }
          case "exited":
            deliverExit({
              exitCode: typeof frame.exitCode === "number" ? frame.exitCode : null,
              signal: null,
            })
            teardownHost()
            return
          case "ack":
            deliverOperationResult(frame.id, true, null)
            return
          case "terminated":
            // The count is the escalation's evidence: zero means the command
            // was already gone, and a caller that cannot see that has to guess.
            deliverOperationResult(
              frame.id,
              true,
              null,
              typeof frame.terminated === "number" ? frame.terminated : 0,
            )
            return
          case "error":
            // A refusal of OUR open is session-fatal for this handle; anything
            // else (a late write refused after exit) changes nothing the exit
            // event has not already said.
            if (frame.id === 1) {
              deliverExit({ exitCode: null, signal: null })
              teardownHost()
            } else {
              deliverOperationResult(
                frame.id,
                false,
                typeof frame.code === "string" ? frame.code : "operation_refused",
              )
            }
            return
          case "fatal":
            deliverExit({ exitCode: null, signal: null })
            teardownHost()
            return
          default:
            // hello_ack, ack, closed, pong, stats_report: nothing to surface.
        }
      }

      const framer = createCodevalancheNativeStdioLineFramer({
        onLine(line) {
          try { handleFrame(readCodevalancheDesktopRustPtyHostFrame(line)) }
          catch { /* Child exit remains authoritative for invalid host frames. */ }
        },
        onOverflow() {
          framer.halt()
          deliverProtocolError({ code: "host_frame_oversize", frameType: "host" })
          deliverExit({ exitCode: null, signal: null })
          teardownHost()
        },
      })
      child.stdout.on("data", (chunk: Buffer | string) => framer.push(chunk))
      child.once("close", () => framer.halt())
      child.on("exit", () => deliverExit({ exitCode: null, signal: null }))
      child.on("error", () => deliverExit({ exitCode: null, signal: null }))

      send({ type: "hello", protocolVersion: PTY_PROTOCOL_VERSION, client: "codevalanche-desktop" })
      send({
        type: "open",
        id: 1,
        command: file,
        args: [...args],
        cwd: options.cwd,
        cols: options.cols ?? 80,
        rows: options.rows ?? 24,
        // EXACTLY the caller's declaration. No env given = empty env: the
        // refuse-don't-inherit posture, matching the host's own default.
        env: environmentEntries(options.env),
      })

      return {
        get pid() {
          return pid
        },
        onData(handler) {
          dataHandlers.push(handler)
        },
        onExit(handler) {
          exitHandlers.push(handler)
        },
        onOperationResult(handler) {
          operationResultHandlers.push(handler)
        },
        onProtocolError(handler) {
          protocolErrorHandlers.push(handler)
        },
        write(data) {
          if (killed || exitDelivered) return
          pendingOperations.push({ kind: "write", data })
          flushPendingOperations()
        },
        resize(cols, rows) {
          if (killed || exitDelivered) return
          pendingOperations.push({ kind: "resize", cols, rows })
          flushPendingOperations()
        },
        interrupt() {
          if (killed || exitDelivered) return
          pendingOperations.push({ kind: "interrupt" })
          flushPendingOperations()
        },
        terminate() {
          if (killed || exitDelivered) return
          pendingOperations.push({ kind: "terminate" })
          flushPendingOperations()
        },
        kill() {
          if (killed) return
          killed = true
          if (sessionId !== null) {
            send({ type: "close", id: nextMessageId++, sessionId })
            send({ type: "shutdown", id: nextMessageId++ })
          }
          teardownHost()
        },
      }
    },
  }
}
