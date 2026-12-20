// TypeScript seam for the Rust codevalanche-native-host (Level 1 beachhead).
//
// This module is deliberately UNWIRED: no product surface imports it yet. It exists so
// the protocol has exactly one typed door on the TS side, with the same fail-closed
// posture as the host: version mismatch, oversized frames and unknown replies are typed
// refusals, never best-effort continues.

import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"

import { NATIVE_MAX_FRAME_BYTES, NATIVE_PROTOCOL_VERSION } from "../generated/contracts/wire-constants/wire-constants.ts"

/** `codevalanche_native_protocol::PROTOCOL_VERSION` and `MAX_FRAME_BYTES` (generated). */
export const CODEVALANCHE_NATIVE_PROTOCOL_VERSION = NATIVE_PROTOCOL_VERSION
export const CODEVALANCHE_NATIVE_MAX_FRAME_BYTES = NATIVE_MAX_FRAME_BYTES

export type CodevalancheNativeHostHello = {
  readonly protocolVersion: number
  readonly host: string
  readonly hostVersion: string
  readonly capabilities: ReadonlyArray<string>
  readonly pid: number
}

type CodevalancheNativeHostHealth = {
  readonly status: "ready"
  readonly uptimeMs: number
}

/**
 * Fail-closed reader for the host's handshake frame. Null means "does not
 * conform": the caller refuses the session, it never patches gaps. A host that
 * cannot name itself, cannot name its version, or reports a pid that is not a
 * real process id is not a host this client will talk to — coercing those to
 * `""` and `0` would have let an unrecognized process complete a handshake.
 *
 * This is the ONE door through which a `hello_ack` becomes a session, and it is
 * a pure function of the frame so a third party can grade a real host's actual
 * bytes with it. The Rust satellite conformance harness does exactly that: the
 * reader that decides whether the product accepts a handshake is the same
 * reader that decides whether `codevalanche-native-host` conformed.
 */
export function readCodevalancheNativeHostHelloAck(value: unknown): CodevalancheNativeHostHello | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  if (frame.type !== "hello_ack") return null
  if (frame.protocolVersion !== CODEVALANCHE_NATIVE_PROTOCOL_VERSION) return null
  const host = typeof frame.host === "string" ? frame.host.trim() : ""
  const hostVersion = typeof frame.hostVersion === "string" ? frame.hostVersion.trim() : ""
  if (!host || !hostVersion) return null
  if (!Array.isArray(frame.capabilities)) return null
  const capabilities: string[] = []
  for (const entry of frame.capabilities) {
    // An unreadable capability entry is refused rather than stringified: a
    // grant list this client cannot read is a grant list it must not honour.
    if (typeof entry !== "string") return null
    capabilities.push(entry)
  }
  const pid = frame.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null
  return { protocolVersion: CODEVALANCHE_NATIVE_PROTOCOL_VERSION, host, hostVersion, capabilities, pid }
}

export class CodevalancheNativeHostProtocolError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "CodevalancheNativeHostProtocolError"
    this.code = code
  }
}

type PendingReply = {
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
}

export type CodevalancheNativeHostSession = {
  readonly hello: CodevalancheNativeHostHello
  readonly ping: (timeoutMs?: number) => Promise<void>
  readonly health: (timeoutMs?: number) => Promise<CodevalancheNativeHostHealth>
  readonly shutdown: (timeoutMs?: number) => Promise<number>
  readonly kill: () => void
  readonly exited: Promise<number | null>
}

const DEFAULT_TIMEOUT_MS = 5_000

export async function connectCodevalancheNativeHost(input: {
  readonly executablePath: string
  readonly clientName: string
  /** Extra argv for the host process. Empty by default. */
  readonly args?: ReadonlyArray<string>
  readonly handshakeTimeoutMs?: number
}): Promise<CodevalancheNativeHostSession> {
  const child: ChildProcessWithoutNullStreams = spawnCodevalancheBackgroundProcess(input.executablePath, input.args ?? [], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code))
  })

  // BigInt() call, not a `0n` literal: the repo's tsconfig.json targets ES6, and
  // a BigInt literal there fails `next build`'s type check with "BigInt literals
  // are not available when targeting lower than ES2020" — which blocks the whole
  // desktop pack/release path. The counter semantics are identical.
  let requestId = BigInt(0)
  const pending = new Map<number, PendingReply>()
  let fatal: CodevalancheNativeHostProtocolError | null = null
  let helloResolve: ((hello: CodevalancheNativeHostHello) => void) | null = null
  let helloReject: ((error: Error) => void) | null = null

  let buffered = ""
  const failEverything = (error: CodevalancheNativeHostProtocolError) => {
    if (fatal) return
    fatal = error
    buffered = ""
    helloReject?.(error)
    helloReject = null
    helloResolve = null
    for (const [, reply] of pending) reply.reject(error)
    pending.clear()
  }

  child.stdout.on("data", (chunk: Buffer) => {
    if (fatal) return
    buffered += chunk.toString("utf8")
    if (Buffer.byteLength(buffered, "utf8") > CODEVALANCHE_NATIVE_MAX_FRAME_BYTES) {
      failEverything(new CodevalancheNativeHostProtocolError("client_frame_bound_exceeded"))
      child.kill()
      return
    }
    for (;;) {
      const newlineAt = buffered.indexOf("\n")
      if (newlineAt < 0) return
      const line = buffered.slice(0, newlineAt).trim()
      buffered = buffered.slice(newlineAt + 1)
      if (line.length === 0) continue
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(line) as Record<string, unknown>
      } catch {
        failEverything(new CodevalancheNativeHostProtocolError("host_frame_unparseable", line.slice(0, 120)))
        child.kill()
        return
      }
      handleFrame(frame)
    }
  })
  child.on("error", (error) => {
    failEverything(new CodevalancheNativeHostProtocolError("host_spawn_failed", String(error)))
  })
  void exited.then(() => {
    if (!fatal) failEverything(new CodevalancheNativeHostProtocolError("host_exited"))
  })

  const handleFrame = (frame: Record<string, unknown>) => {
    const type = frame.type
    if (type === "fatal") {
      failEverything(new CodevalancheNativeHostProtocolError(String(frame.code ?? "unknown_fatal")))
      return
    }
    if (type === "hello_ack") {
      const hello = readCodevalancheNativeHostHelloAck(frame)
      if (!hello) {
        failEverything(new CodevalancheNativeHostProtocolError(
          frame.protocolVersion !== CODEVALANCHE_NATIVE_PROTOCOL_VERSION
            ? "protocol_version_unsupported"
            : "host_hello_malformed",
        ))
        child.kill()
        return
      }
      helloResolve?.(hello)
      helloResolve = null
      helloReject = null
      return
    }
    const id = typeof frame.id === "number" ? frame.id : null
    if (id !== null && pending.has(id)) {
      const reply = pending.get(id) as PendingReply
      pending.delete(id)
      if (type === "error") {
        reply.reject(new CodevalancheNativeHostProtocolError(String(frame.code ?? "unknown_error")))
      } else {
        reply.resolve(frame)
      }
      return
    }
    // A reply nobody asked for is a protocol violation, not noise.
    failEverything(new CodevalancheNativeHostProtocolError("host_unsolicited_frame", String(type)))
    child.kill()
  }

  const send = (message: Record<string, unknown>) => {
    if (fatal) throw fatal
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  const request = (message: Record<string, unknown>, timeoutMs: number) => {
    const id = Number(++requestId)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new CodevalancheNativeHostProtocolError("host_reply_timeout"))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      send({ ...message, id })
    })
  }

  const hello = await new Promise<CodevalancheNativeHostHello>((resolve, reject) => {
    helloResolve = resolve
    helloReject = reject
    const timer = setTimeout(
      () => reject(new CodevalancheNativeHostProtocolError("handshake_timeout")),
      input.handshakeTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
    void Promise.resolve().then(() => {
      try {
        send({
          type: "hello",
          protocolVersion: CODEVALANCHE_NATIVE_PROTOCOL_VERSION,
          client: input.clientName,
        })
      } catch (error) {
        clearTimeout(timer)
        reject(error as Error)
      }
    })
  })

  return {
    hello,
    ping: async (timeoutMs = DEFAULT_TIMEOUT_MS) => {
      const reply = await request({ type: "ping" }, timeoutMs)
      if (reply.type !== "pong") throw new CodevalancheNativeHostProtocolError("host_wrong_reply", String(reply.type))
    },
    health: async (timeoutMs = DEFAULT_TIMEOUT_MS) => {
      const reply = await request({ type: "health" }, timeoutMs)
      if (reply.type !== "health_report" || reply.status !== "ready") {
        throw new CodevalancheNativeHostProtocolError("host_not_ready", JSON.stringify(reply).slice(0, 120))
      }
      return { status: "ready", uptimeMs: Number(reply.uptimeMs ?? 0) }
    },
    shutdown: async (timeoutMs = DEFAULT_TIMEOUT_MS) => {
      await request({ type: "shutdown" }, timeoutMs)
      const code = await exited
      return code ?? -1
    },
    kill: () => child.kill(),
    exited,
  }
}
