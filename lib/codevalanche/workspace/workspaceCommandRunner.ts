import { maskProviderTokenShapes, providerTokenPatterns } from "../redaction/secretShapes.ts"
import { getEnvironment } from '../../config/environment.ts'
import path from "node:path"
import { spawnCodevalancheGuardedHarnessChild } from "../../desktop/codevalancheUnixProcessGroupGuard.ts"
import { resolveCodevalancheWindowsSystemExecutable } from "../../desktop/codevalancheWindowsExecutablePaths.ts"
import { buildCodevalancheWindowsBatchInvocation } from "../../desktop/platform/commands.ts"

import {
  classifyWorkspaceCommandRisk as classifyWorkspaceCommandRiskBase,
  findBlockedWorkspaceCommandReason as findBlockedWorkspaceCommandReasonBase,
  type WorkspaceCommandPolicyDecision,
  type WorkspaceCommandRiskOptions,
} from "./workspaceCommandDenylist.ts"
import { stopCodevalancheWorkspaceProcessTree } from "./workspaceProcessTree.ts" // Lot G — G2 (REL-12)
export type {
  WorkspaceCommandPolicyDecision,
  WorkspaceCommandRisk,
  WorkspaceCommandRiskOptions,
} from "./workspaceCommandDenylist.ts"

/**
 * Preserve filesystem-aware containment for Node command execution while the
 * shared denylist remains safe to load from Studio's browser bundle.
 */
export function classifyWorkspaceCommandRisk(
  command: string,
  options: WorkspaceCommandRiskOptions = {},
): WorkspaceCommandPolicyDecision {
  return classifyWorkspaceCommandRiskBase(command, {
    ...options,
    isTargetOutsideWorkspace: isWorkspaceCommandTargetOutsideNodeWorkspace,
  })
}

export function findBlockedWorkspaceCommandReason(
  command: string,
  options: WorkspaceCommandRiskOptions = {},
): string | null {
  return findBlockedWorkspaceCommandReasonBase(command, {
    ...options,
    isTargetOutsideWorkspace: isWorkspaceCommandTargetOutsideNodeWorkspace,
  })
}

function isWorkspaceCommandTargetOutsideNodeWorkspace(
  target: string,
  options: Pick<WorkspaceCommandRiskOptions, "cwd" | "workspaceRoot">,
): boolean {
  if (options.workspaceRoot) {
    const workspaceRoot = path.resolve(options.workspaceRoot)
    const cwd = options.cwd ? path.resolve(options.cwd) : workspaceRoot
    const normalizedTarget = target.replace(/[\\/]+/g, path.sep)
    const resolvedTarget = path.resolve(cwd, normalizedTarget)
    const relative = path.relative(workspaceRoot, resolvedTarget)
    return relative.startsWith("..") || path.isAbsolute(relative)
  }
  return target.split(/[\\/]+/).filter(Boolean).includes("..")
}

export type WorkspaceCommand = [string, ...string[]]

type WorkspaceCommandLine = {
  binary: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

export type WorkspaceCommandResult = {
  exitCode: number | null
  stderr: string
  stdout: string
  /** Opt-in receipt of raw stdout Buffer bytes, before decoding or redaction. */
  stdoutBytes?: number
}

export type BuildIsolatedWorkspaceEnvOptions = {
  explicitEnv?: Record<string, string | undefined>
  nodeEnv?: string
  sourceEnv?: NodeJS.ProcessEnv
}

const ALLOWED_WORKSPACE_ENV_KEYS = new Set([
  "APPDATA",
  "COMSPEC",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LOCALAPPDATA",
  "NODE",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "SHELL",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
])

const SAFE_EXTRA_ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/i
const SECRET_ENV_KEY_PATTERN = /(?:API[_-]?KEY|AUTH|COOKIE|CREDENTIAL|PASSWORD|SECRET|SESSION|TOKEN)/i
const SECRET_VALUE_ASSIGNMENT = /\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)[^\s"',;]+/gi
const WORKSPACE_PROVIDER_TOKENS = providerTokenPatterns("workspace")

export function buildIsolatedWorkspaceEnv(
  options: BuildIsolatedWorkspaceEnvOptions = {},
): NodeJS.ProcessEnv {
  const source = options.sourceEnv ?? getEnvironment()
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    const normalized = key.toUpperCase()
    if (ALLOWED_WORKSPACE_ENV_KEYS.has(normalized) && !isHostNextRuntimeEnvKey(key)) {
      env[key] = value
    }
  }
  for (const [key, value] of Object.entries(options.explicitEnv || {})) {
    if (value === undefined) continue
    if (!SAFE_EXTRA_ENV_KEY_PATTERN.test(key) || SECRET_ENV_KEY_PATTERN.test(key) || isHostNextRuntimeEnvKey(key)) {
      continue
    }
    env[key] = value
  }
  env.NODE_ENV = options.nodeEnv ?? "production"
  env.NEXT_TELEMETRY_DISABLED = "1"
  return env as NodeJS.ProcessEnv
}

// Host Next/Turbopack internals point at the portal-shell repo. If they leak
// into generated workspaces, Next can trace/compile host files during checks.
export function isHostNextRuntimeEnvKey(key: string) {
  const normalized = key.toUpperCase()
  return (
    normalized === "NEXT_RUNTIME" ||
    normalized === "NEXT_PRIVATE_OUTPUT_TRACE_ROOT" ||
    normalized === "TURBOPACK" ||
    normalized === "TURBOPACK_ROOT" ||
    normalized.startsWith("NEXT_PRIVATE_") ||
    normalized.startsWith("__NEXT")
  )
}

export function buildWorkspaceCommandLine(
  command: WorkspaceCommand,
  platform: NodeJS.Platform = process.platform,
): WorkspaceCommandLine {
  return buildWindowsWorkspaceCommandLine(command, platform, false)
}

export function buildWorkspaceCommandShimLine(
  command: WorkspaceCommand,
  platform: NodeJS.Platform = process.platform,
): WorkspaceCommandLine {
  return buildWindowsWorkspaceCommandLine(command, platform, true)
}

function buildWindowsWorkspaceCommandLine(
  command: WorkspaceCommand,
  platform: NodeJS.Platform,
  forwardingShim: boolean,
): WorkspaceCommandLine {
  const [binary, ...args] = command
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(binary)) {
    return { binary, args }
  }
  const invocation = buildCodevalancheWindowsBatchInvocation({
    normalizedExecutable: path.normalize(binary),
    args,
    mode: forwardingShim ? "forwarding-shim" : "direct-batch",
    resolveSystemExecutable: resolveCodevalancheWindowsSystemExecutable,
  })
  return {
    binary: invocation.command,
    args: invocation.args,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  }
}

export async function runWorkspaceCommand(input: {
  command: WorkspaceCommand
  cwd: string
  explicitEnv?: Record<string, string | undefined>
  maxBuffer?: number
  sourceEnv?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs: number
  captureOutputBytes?: boolean
}): Promise<WorkspaceCommandResult> {
  input.signal?.throwIfAborted()
  const commandLine = buildWorkspaceCommandLine(input.command)
  // Lot G — G2 (REL-12): spawned here, not through execFile. execFile's own
  // timeout and maxBuffer end only the direct child, which on Windows is the
  // cmd.exe that runs a `.cmd` shim (npm.cmd, the stack checks' `cmd /c`); the
  // work behind it kept running. The contract is execFile's:
  // maxBuffer per stream, a non-zero exit returned, the same timeout error.
  const output = await runSpawnedWorkspaceCommand({
    binary: commandLine.binary,
    args: commandLine.args,
    cwd: input.cwd,
    env: buildIsolatedWorkspaceEnv({
      explicitEnv: input.explicitEnv,
      sourceEnv: input.sourceEnv,
    }),
    maxBuffer: input.maxBuffer ?? 1024 * 1024,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    windowsVerbatimArguments: commandLine.windowsVerbatimArguments,
    execFileContract: true,
    captureOutputBytes: input.captureOutputBytes,
  })
  const maskedOutput = {
    stderr: redactWorkspaceCommandOutput(output.stderr),
    stdout: redactWorkspaceCommandOutput(output.stdout),
    ...(input.captureOutputBytes ? {
      stdoutBytes: output.stdoutBytes,
      ...(output.stopped === "overflow" ? { outputExceeded: true } : {}),
    } : {}),
  }
  if (output.stopped === "timeout") {
    throw Object.assign(
      new Error(`Command timed out after ${input.timeoutMs}ms.`),
      {
        code: "WORKSPACE_COMMAND_TIMEOUT",
        timedOut: true,
        ...maskedOutput,
      },
    )
  }
  if (output.stopped === "overflow") {
    throw Object.assign(
      new RangeError(`${output.overflowStream ?? "stdout"} maxBuffer length exceeded`),
      { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", ...maskedOutput },
    )
  }
  if (typeof output.exitCode === "number") {
    return {
      exitCode: output.exitCode,
      ...maskedOutput,
    }
  }
  throw Object.assign(
    new Error(`Command failed: ${[commandLine.binary, ...commandLine.args].join(" ")}`),
    { killed: false, code: null, signal: output.signal, ...maskedOutput },
  )
}

export function tailOutput(value: string, maxLines = 80) {
  const lines = value.replace(/\r\n/g, "\n").split("\n")
  return lines.slice(-Math.max(1, maxLines)).join("\n").trim()
}

export function redactWorkspaceCommandOutput(value: string) {
  return maskProviderTokenShapes(value.replace(SECRET_VALUE_ASSIGNMENT, "$1[REDACTED]"), WORKSPACE_PROVIDER_TOKENS, "[REDACTED]")
}

type SpawnedWorkspaceCommandOutput = Required<WorkspaceCommandResult> & {
  /** Lot G — G2 (REL-12): set when the runner stopped the command's process tree itself. */
  stopped: "timeout" | "overflow" | null
  overflowStream: "stdout" | "stderr" | null
  signal: NodeJS.Signals | null
}

const WORKSPACE_COMMAND_STOP_SETTLEMENT_MS = 5_000

async function runSpawnedWorkspaceCommand(input: {
  args: string[]
  binary: string
  cwd: string
  env: NodeJS.ProcessEnv
  maxBuffer: number
  signal?: AbortSignal
  timeoutMs: number
  windowsVerbatimArguments?: boolean
  /** Preserve execFile's per-stream maxBuffer. */
  execFileContract?: boolean
  captureOutputBytes?: boolean
}): Promise<SpawnedWorkspaceCommandOutput> {
  input.signal?.throwIfAborted()
  return await new Promise((resolve, reject) => {
    const child = spawnCodevalancheGuardedHarnessChild(input.binary, input.args, {
      cwd: input.cwd,
      env: input.env,
      windowsHide: true,
      windowsVerbatimArguments: input.windowsVerbatimArguments,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    child.stdin.end()
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    const streamBytes = { stdout: 0, stderr: 0 }
    let settled = false
    let stopping: { reason: "timeout" | "overflow" | "aborted"; stream: "stdout" | "stderr" | null } | null = null
    let stopComplete = false
    let closed: { exitCode: number | null; signal: NodeJS.Signals | null } | null = null
    let commandError: Error | null = null
    let settlementTimer: ReturnType<typeof setTimeout> | undefined
    const snapshot = () => ({
      stderr: stringifyCommandOutput(Buffer.concat(stderr)),
      stdout: stringifyCommandOutput(Buffer.concat(stdout)),
      stdoutBytes: streamBytes.stdout,
    })
    const refuseUnsettled = () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (settlementTimer !== undefined) clearTimeout(settlementTimer)
      input.signal?.removeEventListener("abort", onAbort)
      // Bytes received before termination/pipe drain are not a final receipt.
      // In particular, a bounded PR reader must not publish a temporal partial
      // using a snapshot taken while more stdout can still arrive.
      reject(Object.assign(new Error("Command termination and output streams did not settle."), {
        code: "WORKSPACE_COMMAND_STOP_UNSETTLED",
        ...(input.captureOutputBytes && stopping?.reason === "overflow" ? { outputExceeded: true } : {}),
      }))
    }
    const awaitSettlement = () => {
      settlementTimer ??= setTimeout(refuseUnsettled, WORKSPACE_COMMAND_STOP_SETTLEMENT_MS)
    }
    const finish = () => {
      if (settled || !closed || (stopping && !stopComplete)) return
      settled = true
      clearTimeout(timeout)
      if (settlementTimer !== undefined) clearTimeout(settlementTimer)
      input.signal?.removeEventListener("abort", onAbort)
      const stoppedReason = stopping?.reason ?? null
      if (stoppedReason === "aborted") {
        reject(Object.assign(new Error("Command aborted.", { cause: input.signal?.reason }), {
          name: "AbortError", code: "ABORT_ERR",
        }))
        return
      }
      if (commandError) {
        reject(input.captureOutputBytes ? Object.assign(commandError, {
          stdoutBytes: streamBytes.stdout,
          ...(stoppedReason === "overflow" ? { outputExceeded: true } : {}),
        }) : commandError)
        return
      }
      resolve({
        exitCode: stopping ? null : closed.exitCode,
        ...snapshot(), stopped: stoppedReason,
        overflowStream: stopping?.stream ?? null, signal: stopping ? null : closed.signal,
      })
    }
    // Lot G — G2 (REL-12): the whole tree (its process group off Windows), then
    // closed output pipes, then the answer, so a caller that sees the timeout
    // also sees the workspace's files released. Keep counting raw chunks
    // throughout termination. The stop helper can finish before pipes drain,
    // and close can precede helper completion. An abort outranks a timeout or
    // an overflow: the caller asked for the AbortError.
    const stop = (stopped: "timeout" | "overflow" | "aborted", overflowStream: "stdout" | "stderr" | null) => {
      if (settled) return
      if (stopping) {
        if (stopping.reason !== "aborted" && stopped !== stopping.reason
          && (stopped === "aborted" || stopped === "overflow")) stopping = { reason: stopped, stream: overflowStream }
        return
      }
      stopping = { reason: stopped, stream: overflowStream }
      clearTimeout(timeout)
      awaitSettlement()
      void stopCodevalancheWorkspaceProcessTree(child, "SIGKILL", process.platform !== "win32").then(() => {
        stopComplete = true
        finish()
      }, refuseUnsettled)
    }
    const onAbort = () => stop("aborted", null)
    const timeout = setTimeout(() => stop("timeout", null), input.timeoutMs)

    function appendOutput(stream: "stdout" | "stderr", target: Buffer[], chunk: Buffer) {
      if (settled) return
      outputBytes += chunk.byteLength
      streamBytes[stream] += chunk.byteLength
      const bufferedBytes = input.execFileContract ? streamBytes[stream] : outputBytes
      if (bufferedBytes > input.maxBuffer) {
        const remaining = Math.max(0, input.maxBuffer - (bufferedBytes - chunk.byteLength))
        if (remaining > 0) target.push(chunk.subarray(0, remaining))
        stop("overflow", stream)
        return
      }
      if (stopping?.reason !== "overflow") target.push(chunk)
    }

    child.stdout.on("data", (chunk: Buffer) => appendOutput("stdout", stdout, chunk))
    child.stderr.on("data", (chunk: Buffer) => appendOutput("stderr", stderr, chunk))
    child.stdin.on("error", () => undefined)
    child.on("error", (error) => {
      if (settled) return
      commandError = error
      clearTimeout(timeout)
      awaitSettlement()
      if (child.pid !== undefined) stop("timeout", null)
      finish()
    })
    child.on("close", (exitCode, signal) => {
      if (settled) return
      closed = { exitCode, signal }
      clearTimeout(timeout)
      finish()
    })
    input.signal?.addEventListener("abort", onAbort, { once: true })
    if (input.signal?.aborted) onAbort()
  })
}

function stringifyCommandOutput(value: string | Uint8Array) {
  return typeof value === "string" ? value : Buffer.from(value).toString("utf8")
}
