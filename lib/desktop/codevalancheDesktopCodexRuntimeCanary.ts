import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import path from "node:path"
import type { CodevalancheRuntimePackDescriptor } from "../ai/runtimePackDescriptor.ts"
import { createCodevalancheDesktopCodexCliAppServerSession, CodevalancheDesktopCodexCliAppServerProcessError, type CodevalancheDesktopCodexCliAppServerSpawn, type CodevalancheDesktopCodexCliTerminateAppServerTree } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import { buildCodevalancheDesktopCodexCliAppServerArgs, buildCodevalancheDesktopCodexCliAppServerInitializeParams, readCodevalancheDesktopCodexModelListPage } from "./codevalancheDesktopCodexCliAppServerContract.ts"
import { terminateCodevalancheDesktopCodexCliAppServerTree } from "./codevalancheDesktopCodexCliProcessTree.ts"
import { inspectCodevalancheDesktopCodexCliNativeBinary, assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn } from "./codevalancheDesktopCodexCliNativeIdentity.ts"
import { retryCodevalancheWhileBusy } from "./codevalancheDesktopBusyRetry.ts"

export async function canaryCodevalancheDesktopCodexRuntime(input: {
  readonly descriptor: CodevalancheRuntimePackDescriptor
  readonly payloadRoot: string
  readonly stateRoot: string
  readonly deps?: {
    readonly timeoutMs?: number
    readonly runVersion?: (executable: string, env: Readonly<Record<string, string>>, cwd: string, signal: AbortSignal) => Promise<string>
    readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
    readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
    /** Tests only: how long a folder Windows still reports as in use is retried. */
    readonly busyRetry?: Parameters<typeof retryCodevalancheWhileBusy>[1]
  }
}): Promise<boolean> {
  const parent = path.join(input.stateRoot, "runtime-packs", "work")
  if (!path.isAbsolute(input.stateRoot)) return false
  mkdirSync(/*turbopackIgnore: true*/ parent, { recursive: true })
  if (realpathSync.native(/*turbopackIgnore: true*/ parent) !== path.resolve(parent)) return false
  const root = await mkdtemp(/*turbopackIgnore: true*/ path.join(parent, "canary-"))
  const entry = input.descriptor.payload.find(member => member.file === input.descriptor.entrypoint)
  const executablePath = path.resolve(input.payloadRoot, input.descriptor.entrypoint)
  const timeoutMs = Math.min(30_000, Math.max(1, input.deps?.timeoutMs ?? 30_000))
  // A held timer, not AbortSignal.timeout(): that one does not keep Node alive,
  // so a request left unanswered after the CLI exited let the robot's qualifier
  // end on "unsettled top-level await" (run 48366974931) instead of a timeout.
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new DOMException("canary_timeout", "TimeoutError")), timeoutMs)
  const signal = deadline.signal
  const started = Date.now()
  try {
    const env = createCanaryEnvironment(root)
    if (!entry || !path.relative(path.resolve(input.payloadRoot), executablePath) || path.relative(path.resolve(input.payloadRoot), executablePath).startsWith("..")) return false
    const binary = await inspectCodevalancheDesktopCodexCliNativeBinary(executablePath, process.platform, entry.sha256)
    if (binary.sha256 !== entry.sha256) return false
    assertCodevalancheDesktopCodexCliNativeBinaryIdentityAtSpawn(binary, process.platform)
    const version = await (input.deps?.runVersion ?? runCanaryVersion)(executablePath, env, root, signal)
    if (signal.aborted || version.trim() !== `codex-cli ${input.descriptor.engineVersion}`) return false
    const session = await createCodevalancheDesktopCodexCliAppServerSession({
      purpose: "metadata", installApplyPatchShim: false,
      args: buildCodevalancheDesktopCodexCliAppServerArgs(), cwd: root, env, executablePath,
      trustedRuntime: { executablePath, sha256: entry.sha256, version: input.descriptor.engineVersion, source: "active-pack" },
      platform: process.platform, signal, wholeSessionTimeoutMs: Math.max(1, timeoutMs - (Date.now() - started)),
      spawnImpl: input.deps?.spawnImpl, terminateProcessTree: input.deps?.terminateProcessTree,
    })
    try {
      const initialized: unknown = await session.request("initialize", buildCodevalancheDesktopCodexCliAppServerInitializeParams())
      if (!initialized || typeof initialized !== "object" || Array.isArray(initialized)) return false
      const shape = initialized as Record<string, unknown>
      if (!["userAgent", "codexHome", "platformFamily", "platformOs"].every(key => typeof shape[key] === "string" && (shape[key] as string).length > 0)) return false
      if (path.resolve(shape.codexHome as string) !== path.resolve(env.CODEX_HOME)) return false
      session.notify("initialized")
      try {
        const page = readCodevalancheDesktopCodexModelListPage(await session.request("model/list", { limit: 100, cursor: null, includeHidden: false }))
        return page.droppedEntryCount === 0
      } catch (error) {
        // Numeric authentication refusals are protocol evidence; arbitrary
        // provider errors and method-not-found do not pass the canary.
        return error instanceof CodevalancheDesktopCodexCliAppServerProcessError && error.code === "request_failed"
          && error.requestMethod === "model/list" && [401, 403].includes(error.protocolErrorCode ?? 0)
      }
    } finally { await session.dispose() }
  } catch { return false }
  finally { clearTimeout(timer); await removeCanaryProfile(root, parent, input.deps?.busyRetry) }
}

/** Same empty-profile layout as product probes, constructed from zero. */
function createCanaryEnvironment(root: string): Readonly<Record<string, string>> {
  const home = path.join(root, "home")
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp"), CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
    CODEX_HOME: path.join(root, "harness", "codex"), CLAUDE_CONFIG_DIR: path.join(root, "harness", "claude"), DISABLE_AUTOUPDATER: "1",
    ...(process.platform === "win32" ? { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", PATH: "C:\\Windows\\System32" } : { PATH: "/usr/bin:/bin" }),
  }
  for (const directory of [env.HOME, env.APPDATA, env.LOCALAPPDATA, env.TEMP, env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]) mkdirSync(/*turbopackIgnore: true*/ directory, { recursive: true })
  return Object.freeze(env)
}

async function runCanaryVersion(executable: string, env: Readonly<Record<string, string>>, cwd: string, signal: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("canary_timeout"))
    const child = spawnCodevalancheBackgroundProcess(executable, ["--version"], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
    let output = "", settled = false, terminating = false
    const finish = (error?: Error) => { if (settled) return; settled = true; signal.removeEventListener("abort", abort); if (error) reject(error); else resolve(output) }
    const abort = () => {
      if (settled || terminating) return
      terminating = true
      void (child.pid ? terminateCodevalancheDesktopCodexCliAppServerTree({ pid: child.pid, platform: process.platform, env }) : Promise.resolve(false))
        .then(() => { child.kill("SIGKILL"); finish(new Error("canary_timeout")) })
    }
    signal.addEventListener("abort", abort, { once: true })
    child.stdout.on("data", bytes => { output += String(bytes); if (Buffer.byteLength(output) > 4096) abort() })
    child.once("error", () => finish(new Error("canary_version_failed")))
    child.once("close", code => finish(code === 0 ? undefined : new Error("canary_version_failed")))
  })
}

/**
 * A folder Windows still reports as in use right after Codex exited is retried
 * (codevalancheDesktopBusyRetry.ts). If it stays busy it is left in `work/` and
 * the verdict stands: a slow handle release says nothing about the runtime,
 * and before this every Codex from 0.175 on failed its canary here.
 */
async function removeCanaryProfile(root: string, parent: string, busyRetry?: Parameters<typeof retryCodevalancheWhileBusy>[1]): Promise<void> {
  if (path.relative(parent, root).startsWith("..") || path.resolve(root) === path.resolve(parent)) throw new Error("canary_cleanup_escape")
  const entries: Array<{ file: string; directory: boolean }> = []
  const inspect = (file: string) => {
    const stat = lstatSync(/*turbopackIgnore: true*/ file)
    if (stat.isSymbolicLink() || realpathSync.native(/*turbopackIgnore: true*/ file) !== path.resolve(file)) throw new Error("canary_cleanup_reparse")
    if (stat.isDirectory()) for (const name of readdirSync(/*turbopackIgnore: true*/ file)) inspect(path.join(file, name))
    entries.push({ file, directory: stat.isDirectory() })
  }
  inspect(root)
  try {
    for (const entry of entries) {
      if (lstatSync(/*turbopackIgnore: true*/ entry.file).isSymbolicLink()) throw new Error("canary_cleanup_reparse")
      await retryCodevalancheWhileBusy(() => entry.directory ? rmdirSync(/*turbopackIgnore: true*/ entry.file) : unlinkSync(/*turbopackIgnore: true*/ entry.file), busyRetry)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES" && code !== "ENOTEMPTY") throw error
  }
}
