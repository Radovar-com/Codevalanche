import { createHash } from "node:crypto"
import { accessSync, constants, lstatSync, realpathSync } from "node:fs"
import path from "node:path"
import { resolveCodevalancheWindowsSystemExecutable } from "./codevalancheWindowsExecutablePaths.ts"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
import { buildCodevalancheWindowsBatchInvocation } from "./platform/commands.ts"

const MAX_EXECUTABLE_CHARS = 8_192
const MAX_ARGUMENT_COUNT = 256
const MAX_ARGUMENT_CHARS = 32_768
const MAX_ARGV_BYTES = 64 * 1024

const CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX = Object.freeze({
  "journal-writer": Object.freeze({
    authority: "journal.persistence@current",
    windowsBatchShim: false,
    windowsPowerShellScript: false,
  }),
  "journal-preparation": Object.freeze({
    authority: "journal.verification@current",
    windowsBatchShim: false,
    windowsPowerShellScript: false,
  }),
  "claude-auth": Object.freeze({
    authority: "claude.secret-authority@current",
    windowsBatchShim: true,
    windowsPowerShellScript: false,
  }),
})

export type CodevalancheDesktopProcessCaller = keyof typeof CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX
type CodevalancheDesktopProcessLauncher = "direct" | "windows-batch-shim"
type CodevalancheDesktopProcessLaunchDenial =
  | "process_launch_unknown_caller"
  | "process_launch_executable_invalid"
  | "process_launch_executable_unavailable"
  | "process_launch_executable_indirection"
  | "process_launch_executable_not_file"
  | "process_launch_executable_untrusted"
  | "process_launch_argv_invalid"
  | "process_launch_argv_too_large"
  | "process_launch_launcher_denied"

type CodevalancheDesktopProcessLaunchReceipt = Readonly<{
  format: "codevalanche.desktop.process-launch.v1"
  verdict: "allowed" | "denied"
  caller: CodevalancheDesktopProcessCaller | null
  authority: string | null
  launcher: CodevalancheDesktopProcessLauncher | null
  shell: false
  executableSha256: string | null
  argvSha256: string | null
  argumentCount: number
  reason: CodevalancheDesktopProcessLaunchDenial | null
}>

export type CodevalancheDesktopProcessLaunchPlan =
  | Readonly<{
      ok: true
      command: string
      args: string[]
      spawnOptions: Readonly<{
        shell: false
        windowsVerbatimArguments?: true
      }>
      receipt: CodevalancheDesktopProcessLaunchReceipt
    }>
  | Readonly<{
      ok: false
      receipt: CodevalancheDesktopProcessLaunchReceipt
    }>

/**
 * The one argv authority for Codevalanche-owned child-process seams that are not
 * interactive terminals. The caller vocabulary is closed, raw argv never
 * enters the receipt, and Node's `shell` mode is never enabled.
 */
export function buildCodevalancheDesktopProcessLaunchPlan(input: {
  caller: CodevalancheDesktopProcessCaller
  executable: string
  args: readonly string[]
  platform?: NodeJS.Platform
}): CodevalancheDesktopProcessLaunchPlan {
  const caller = isCodevalancheDesktopProcessCaller(input?.caller) ? input.caller : null
  if (!caller) return deniedReceipt(null, "process_launch_unknown_caller")
  const rule = CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX[caller]
  const executable = normalizeExecutable(input.executable)
  if (!executable) return deniedReceipt(caller, "process_launch_executable_invalid")

  const argv = normalizeArgv(input.args)
  if (argv.ok === false) return deniedReceipt(caller, argv.reason)

  const platform = input.platform ?? process.platform
  if (!path.isAbsolute(executable)) {
    return deniedReceipt(caller, "process_launch_executable_invalid")
  }
  const identity = resolveAbsoluteExecutableIdentity(executable, platform)
  if (identity.ok === false) return deniedReceipt(caller, identity.reason)
  const verifiedExecutable = identity.executable

  const launchKind = codevalancheDesktopPlatform(platform).commands.launchKind(verifiedExecutable)
  if (launchKind === "powershell_script") {
    return deniedReceipt(caller, "process_launch_launcher_denied")
  }
  if (launchKind === "windows_batch") {
    if (!rule.windowsBatchShim) return deniedReceipt(caller, "process_launch_launcher_denied")
    const invocation = buildCodevalancheWindowsBatchInvocation({
      normalizedExecutable: path.win32.normalize(verifiedExecutable),
      args: argv.args,
      mode: "forwarding-shim",
      resolveSystemExecutable: resolveCodevalancheWindowsSystemExecutable,
    })
    const receipt = allowedReceipt(caller, "windows-batch-shim", verifiedExecutable, argv.args)
    return Object.freeze({
      ok: true as const,
      command: invocation.command,
      args: invocation.args,
      spawnOptions: Object.freeze({ shell: false as const, windowsVerbatimArguments: invocation.windowsVerbatimArguments }),
      receipt,
    })
  }

  const receipt = allowedReceipt(caller, "direct", verifiedExecutable, argv.args)
  return Object.freeze({
    ok: true as const,
    command: verifiedExecutable,
    args: [...argv.args],
    spawnOptions: Object.freeze({ shell: false as const }),
    receipt,
  })
}

function normalizeExecutable(value: unknown): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  if (!normalized || normalized.length > MAX_EXECUTABLE_CHARS || /[\0\r\n]/u.test(normalized)) return null
  return normalized
}

function normalizeArgv(value: unknown):
  | { ok: true; args: string[] }
  | { ok: false; reason: "process_launch_argv_invalid" | "process_launch_argv_too_large" } {
  if (!Array.isArray(value)) return { ok: false, reason: "process_launch_argv_invalid" }
  if (value.length > MAX_ARGUMENT_COUNT) return { ok: false, reason: "process_launch_argv_too_large" }
  const args: string[] = []
  for (const argument of value) {
    if (typeof argument !== "string" || /[\0\r\n]/u.test(argument)) {
      return { ok: false, reason: "process_launch_argv_invalid" }
    }
    if (argument.length > MAX_ARGUMENT_CHARS) {
      return { ok: false, reason: "process_launch_argv_too_large" }
    }
    args.push(argument)
  }
  if (Buffer.byteLength(JSON.stringify(args), "utf8") > MAX_ARGV_BYTES) {
    return { ok: false, reason: "process_launch_argv_too_large" }
  }
  return { ok: true, args }
}

function resolveAbsoluteExecutableIdentity(
  executable: string,
  platform: NodeJS.Platform,
):
  | { ok: true; executable: string }
  | { ok: false; reason: CodevalancheDesktopProcessLaunchDenial } {
  let resolved = path.resolve(executable)
  const filesystem = codevalancheDesktopPlatform(platform).filesystem
  if (filesystem.canonicalExecutableStrategy === "posix_realpath") {
    try {
      resolved = realpathSync.native(resolved)
    } catch {
      return { ok: false, reason: "process_launch_executable_unavailable" }
    }
  }

  const identityDenial = verifyCanonicalExecutableIdentity(resolved, platform)
  if (identityDenial !== null) return { ok: false, reason: identityDenial }
  if (filesystem.checkExecutablePermissions) {
    try {
      const stats = lstatSync(resolved)
      const currentUid = typeof process.getuid === "function" ? process.getuid() : null
      const trustedOwner = currentUid === null || stats.uid === 0 || stats.uid === currentUid
      if (!trustedOwner || (stats.mode & 0o002) !== 0 || (stats.mode & 0o111) === 0) {
        return { ok: false, reason: "process_launch_executable_untrusted" }
      }
      accessSync(resolved, constants.X_OK)
    } catch {
      return { ok: false, reason: "process_launch_executable_untrusted" }
    }
  }
  return { ok: true, executable: resolved }
}

function verifyCanonicalExecutableIdentity(
  resolved: string,
  platform: NodeJS.Platform,
): CodevalancheDesktopProcessLaunchDenial | null {
  const root = path.parse(resolved).root
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean)
  let current = root
  try {
    for (const segment of segments) {
      current = path.join(current, segment)
      const stats = lstatSync(current)
      if (stats.isSymbolicLink()) return "process_launch_executable_indirection"
      const canonical = realpathSync.native(current)
      if (!samePath(canonical, current, platform)) return "process_launch_executable_indirection"
    }
    if (!lstatSync(resolved).isFile()) return "process_launch_executable_not_file"
  } catch {
    return "process_launch_executable_unavailable"
  }
  return null
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return codevalancheDesktopPlatform(platform).filesystem.sameCanonicalExecutablePath(left, right)
}

function allowedReceipt(
  caller: CodevalancheDesktopProcessCaller,
  launcher: CodevalancheDesktopProcessLauncher,
  executable: string,
  args: readonly string[],
): CodevalancheDesktopProcessLaunchReceipt {
  return Object.freeze({
    format: "codevalanche.desktop.process-launch.v1" as const,
    verdict: "allowed" as const,
    caller,
    authority: CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX[caller].authority,
    launcher,
    shell: false as const,
    executableSha256: sha256(executable),
    argvSha256: sha256(JSON.stringify(args)),
    argumentCount: args.length,
    reason: null,
  })
}

function deniedReceipt(
  caller: CodevalancheDesktopProcessCaller | null,
  reason: CodevalancheDesktopProcessLaunchDenial,
): CodevalancheDesktopProcessLaunchPlan {
  const receipt: CodevalancheDesktopProcessLaunchReceipt = Object.freeze({
    format: "codevalanche.desktop.process-launch.v1" as const,
    verdict: "denied" as const,
    caller,
    authority: caller ? CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX[caller].authority : null,
    launcher: null,
    shell: false as const,
    executableSha256: null,
    argvSha256: null,
    argumentCount: 0,
    reason,
  })
  return Object.freeze({ ok: false as const, receipt })
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function isCodevalancheDesktopProcessCaller(value: unknown): value is CodevalancheDesktopProcessCaller {
  return typeof value === "string" && Object.hasOwn(CODEVALANCHE_DESKTOP_PROCESS_PERMISSION_MATRIX, value)
}
