import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"

import {
  inspectCodevalancheDesktopCodexCliManagedAuth,
} from "./codevalancheDesktopCodexCliSanitizedAuth.ts"
import { isCodevalancheDesktopCodexHistorySeparated, resolveCodevalancheDesktopOwnCodexHome } from "./codevalancheDesktopCodexHome.ts"
const MAX_AUTH_JSON_BYTES = 1024 * 1024

/**
 * Why the credential file's POSIX permissions were refused. Never reached on
 * win32, where the ACL model makes the mode bits meaningless.
 */
type CodevalancheDesktopCodexCliAuthPermissionVerdict =
  | "ok"
  | "group_or_other_accessible"
  | "not_owned_by_this_user"

export type CodevalancheDesktopCodexCliSourceAuthPresence =
  | { readonly state: "absent" }
  | { readonly state: "invalid" }
  /**
   * The file is structurally a real credential but its POSIX permissions let
   * another account read it, or another account owns it. Codevalanche still
   * refuses to load it - this state is NOT a relaxation - but it is separated
   * from "invalid" because it is the one refusal the user can repair, and
   * because "invalid" gave them nothing to act on.
   *
   * Unreachable on Windows by construction.
   */
  | {
    readonly state: "insecure_permissions"
    readonly authFile: string
    readonly codexHome: string
    /** Observed permission bits as four octal digits, e.g. "0644". */
    readonly mode: string
    readonly reason: Exclude<CodevalancheDesktopCodexCliAuthPermissionVerdict, "ok">
  }
  | {
    readonly state: "reconnect_required"
    readonly renewable: boolean
    readonly authFile: string
    readonly codexHome: string
    readonly identity: string
    readonly accountRef: string
    readonly planType: string | null
    readonly email: string | null
  }
  | { readonly state: "unsupported"; readonly authMode: "api_key" | "other" }
  | {
    readonly state: "present"
    readonly authFile: string
    readonly codexHome: string
    readonly identity: string
    /** Bound account_id verified from both JWTs by the managed-auth inspector. */
    readonly accountRef: string
    /**
     * The subscription tier the credential itself names (`chatgpt_plan_type`),
     * agreed by both JWTs - the inspector rejects the auth outright when the
     * id and access tokens disagree, so this is never a guess between two
     * candidates. Null when the credential names no tier; NEVER inferred from
     * quota, model access or anything else the product can observe.
     *
     * It was already parsed here and then dropped on the floor, which is why
     * every surface downstream had to say "unknown plan" about a credential
     * that had named its plan all along.
     */
    readonly planType: string | null
    /** Display identity from the credential's own id token; null when absent. */
    readonly email: string | null
  }

/** Read-only presence proof used before any trusted native status process. */
export function inspectCodevalancheDesktopCodexCliSourceAuth(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): CodevalancheDesktopCodexCliSourceAuthPresence {
  let codexHome: string | null
  try {
    codexHome = resolveCodevalancheDesktopCodexCliSourceCodexHome(env, platform)
  } catch {
    return { state: "invalid" }
  }
  if (!codexHome) return { state: "absent" }
  try {
    const homeStats = lstatSync(codexHome, { bigint: true })
    const resolvedHome = realpathSync(codexHome)
    if (
      homeStats.isSymbolicLink()
      || !homeStats.isDirectory()
      || !samePath(codexHome, resolvedHome, platform)
    ) return { state: "invalid" }
    const authFile = path.join(codexHome, "auth.json")
    let stats
    try {
      stats = lstatSync(authFile, { bigint: true })
    } catch (error) {
      return isNodeErrorCode(error, "ENOENT") ? { state: "absent" } : { state: "invalid" }
    }
    const resolvedAuth = realpathSync(authFile)
    if (
      stats.isSymbolicLink()
      || !stats.isFile()
      || stats.nlink !== BigInt(1)
      || stats.size <= BigInt(0)
      || stats.size > BigInt(MAX_AUTH_JSON_BYTES)
      || !samePath(authFile, resolvedAuth, platform)
    ) return { state: "invalid" }
    const permissions = classifyCodevalancheDesktopCodexCliAuthFilePermissions({
      mode: stats.mode,
      platform,
      processUid: process.getuid?.(),
      uid: stats.uid,
    })
    if (permissions !== "ok") {
      return {
        state: "insecure_permissions",
        authFile,
        codexHome,
        mode: formatCodevalancheDesktopCodexCliAuthFileMode(stats.mode),
        reason: permissions,
      }
    }
    const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(readFileSync(authFile))
    if (inspected.state === "invalid") return { state: "invalid" }
    if (inspected.state === "unsupported") {
      return {
        state: "unsupported",
        authMode: inspected.authMode,
      }
    }
    return {
      state: inspected.state === "ready" ? "present" : "reconnect_required",
      renewable: inspected.state === "reconnect_required" && inspected.renewable,
      authFile,
      codexHome,
      identity: [
        resolvedAuth,
        stats.dev,
        stats.ino,
        stats.size,
        stats.mtimeNs,
        stats.ctimeNs,
      ].join(":"),
      accountRef: inspected.accountId,
      planType: inspected.planType,
      email: inspected.email,
    }
  } catch (error) {
    return isNodeErrorCode(error, "ENOENT") ? { state: "absent" } : { state: "invalid" }
  }
}

/**
 * The whole permission law, as a pure function over the four numbers that decide
 * it. Split out of the stat walk so the matrix can be asserted from a Windows
 * host, where no test can ever produce a group-readable file to stat.
 *
 * The rule is unchanged from the one that shipped: on a POSIX host the file must
 * be owned by the running user and carry no group or other bits at all. Windows
 * is admitted unconditionally, exactly as before - its ACLs are not expressible
 * in st_mode, so reading those bits there would refuse honest files.
 */
function classifyCodevalancheDesktopCodexCliAuthFilePermissions(input: {
  readonly mode: bigint
  readonly platform: NodeJS.Platform
  readonly processUid: number | undefined
  readonly uid: bigint
}): CodevalancheDesktopCodexCliAuthPermissionVerdict {
  if (input.platform === "win32") return "ok"
  if (input.processUid === undefined) return "not_owned_by_this_user"
  if (input.uid !== BigInt(input.processUid)) return "not_owned_by_this_user"
  if ((input.mode & BigInt(0o077)) !== BigInt(0)) return "group_or_other_accessible"
  return "ok"
}

/** st_mode's permission bits as the four octal digits chmod speaks. */
function formatCodevalancheDesktopCodexCliAuthFileMode(mode: bigint): string {
  return (mode & BigInt(0o7777)).toString(8).padStart(4, "0")
}

export function resolveCodevalancheDesktopCodexCliSourceCodexHome(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | null {
  const explicitNativeHome = env.CODEX_HOME?.trim()
  if (explicitNativeHome) {
    return path.isAbsolute(explicitNativeHome) ? path.resolve(explicitNativeHome) : null
  }
  // Separate history: Codevalanche's own home is its default, never ~/.codex.
  if (isCodevalancheDesktopCodexHistorySeparated(env)) return resolveCodevalancheDesktopOwnCodexHome(env)
  const profile = platform === "win32" ? env.USERPROFILE?.trim() : env.HOME?.trim()
  const candidate = profile ? path.join(profile, ".codex") : ""
  return candidate && path.isAbsolute(candidate) ? path.resolve(candidate) : null
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => {
    const normalized = path.resolve(value).replace(/\\/g, "/")
    return platform === "win32" ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code)
}
