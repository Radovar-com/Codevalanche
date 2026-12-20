import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import { inspectCodevalancheDesktopCodexCliManagedAuth } from "./codevalancheDesktopCodexCliSanitizedAuth.ts"
import os from "node:os"
import { getEnvironment } from "../config/environment.ts"
import path from "node:path"

/**
 * Which Codex home Codevalanche runs in.
 *
 * The official Codex CLI keeps every persisted thread, its index and its
 * sign-in under one `CODEX_HOME`. When Codevalanche and the Codex app both use
 * the CLI's default `~/.codex`, every Codevalanche conversation is also a
 * thread in the Codex app, and continuing it in either app continues the same
 * native history.
 *
 * Separation gives Codevalanche its own durable home inside its user data
 * (`providers/codex-subscription`, the folder Codevalanche's own Codex sign-in
 * already writes to). It is set only for Codevalanche's processes, never for
 * the Codex app and never globally. It is the default as soon as that home holds
 * a usable sign-in from the official `codex login`, so nobody is signed out:
 * until then Codevalanche keeps using the shared default exactly as before.
 *
 * Nothing is copied, linked or migrated between the two homes. Conversations
 * that already live in the shared home keep resuming there (see
 * `selectCodevalancheDesktopCodexContinuationHome`).
 */

const CODEVALANCHE_DESKTOP_CODEX_OWN_HOME_SEGMENTS = ["providers", "codex-subscription"] as const
const CODEVALANCHE_DESKTOP_CODEX_HISTORY_SEPARATION_FILE = "codex-history-separation.json"
const SEPARATION_FORMAT = "codevalanche.desktop.codex_history_separation.v1"

type Env = Readonly<Record<string, string | undefined>>

const QA_PROFILE_NAME = /^creator-desktop-test(?:-[1-4])?$/u

function qaProfileRoot(value: string | undefined): string | null {
  if (!value || !path.isAbsolute(value)) return null
  const profile = path.resolve(value)
  const root = path.dirname(profile)
  return path.basename(profile) === "live" && QA_PROFILE_NAME.test(path.basename(root)) ? root : null
}

function matchesAbsolutePath(value: string | undefined, expected: string): boolean {
  return !!value && path.isAbsolute(value)
    && (process.platform !== "win32" || path.parse(value).root.length > 1)
    && path.resolve(value) === expected
}

/** Boot provides both the owned profile and its dedicated Codex home. */
export function resolveCodevalancheDesktopQaCodexHome(env: Env): { readonly home: string | null } | null {
  const desktop = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  const legacyDesktop = env.CREATOR_DESKTOP_USER_DATA_DIR?.trim()
  const root = qaProfileRoot(desktop) ?? qaProfileRoot(legacyDesktop)
  if (!root) return null

  const profile = path.join(root, "live")
  const home = path.join(root, "agent-home", ".codex")
  const debugHome = env.CODEVALANCHE_DESKTOP_CODEX_HOME?.trim()
  if ((desktop && !matchesAbsolutePath(desktop, profile))
    || (legacyDesktop && !matchesAbsolutePath(legacyDesktop, profile))
    || !matchesAbsolutePath(env.CODEX_HOME?.trim(), home)
    || (debugHome !== undefined && !matchesAbsolutePath(debugHome, home))) {
    return { home: null }
  }
  return { home }
}

function userDataRoot(env: Env): string | null {
  if (resolveCodevalancheDesktopQaCodexHome(env)) return null
  const root = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  return root && path.isAbsolute(root) ? path.resolve(root) : null
}

/**
 * The CLI's own default home, shared with the Codex app: CODEX_HOME when it is
 * set, as the Codex CLI reads it, otherwise ~/.codex. A test profile names its
 * own CODEX_HOME, so it never reads the person's ~/.codex (Ș4, 28 Nov 2026).
 */
function defaultCodexHome(): string {
  return path.join(/* turbopackIgnore: true */ os.homedir(), ".codex")
}

export function resolveCodevalancheDesktopSharedCodexHome(env: Env = getEnvironment()): string | null {
  const qa = resolveCodevalancheDesktopQaCodexHome(env)
  if (qa) return qa.home
  const named = env.CODEX_HOME?.trim()
  if (!named) return defaultCodexHome()
  return path.isAbsolute(named) ? path.resolve(named) : null
}

/** Codevalanche's own Codex home, or null outside the desktop app. */
export function resolveCodevalancheDesktopOwnCodexHome(env: Env): string | null {
  const root = userDataRoot(env)
  return root ? path.join(/* turbopackIgnore: true */ root, ...CODEVALANCHE_DESKTOP_CODEX_OWN_HOME_SEGMENTS) : null
}

function separationFile(env: Env): string | null {
  const root = userDataRoot(env)
  return root ? path.join(/* turbopackIgnore: true */ root, CODEVALANCHE_DESKTOP_CODEX_HISTORY_SEPARATION_FILE) : null
}

function isPlainDirectory(candidate: string): boolean {
  try {
    const stats = lstatSync(candidate)
    return stats.isDirectory() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

function isPlainFile(candidate: string): boolean {
  try {
    const stats = lstatSync(candidate)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

type SignIn = { readonly usable: boolean; readonly accountId: string | null }
const signInCache = new Map<string, { key: string; value: SignIn }>()
const NO_SIGN_IN: SignIn = { usable: false, accountId: null }

/** A home's CLI sign-in: usable when current or renewable by the CLI itself. */
function readHomeSignIn(home: string | null): SignIn {
  if (!home || !isPlainDirectory(home)) return NO_SIGN_IN
  const file = path.join(home, "auth.json")
  let key: string
  try {
    const stats = lstatSync(file)
    if (!stats.isFile() || stats.isSymbolicLink()) return NO_SIGN_IN
    key = `${stats.mtimeMs}:${stats.size}`
  } catch {
    return NO_SIGN_IN
  }
  const cached = signInCache.get(file)
  if (cached?.key === key) return cached.value
  let value = NO_SIGN_IN
  try {
    const state = inspectCodevalancheDesktopCodexCliManagedAuth(readFileSync(file))
    if (state.state === "ready" || (state.state === "reconnect_required" && state.renewable)) {
      value = { usable: true, accountId: state.accountId }
    }
  } catch {
    value = NO_SIGN_IN
  }
  signInCache.set(file, { key, value })
  return value
}

/**
 * The own home holds a usable sign-in for the same account Codevalanche
 * already runs as. When the shared home is signed in to ANOTHER account, the
 * own home does not take over on its own: that would switch the person's
 * account without asking.
 */
export function hasCodevalancheDesktopOwnCodexSignIn(env: Env): boolean {
  const own = readHomeSignIn(resolveCodevalancheDesktopOwnCodexHome(env))
  if (!own.usable) return false
  const shared = readHomeSignIn(resolveCodevalancheDesktopSharedCodexHome(env))
  return !shared.usable || shared.accountId === own.accountId
}

/** The person chose to share history with the Codex app again. Default: not. */
function readSharedChoice(env: Env): boolean {
  const file = separationFile(env)
  if (!file || !isPlainFile(file)) return false
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { format?: unknown; separated?: unknown }
    return parsed?.format === SEPARATION_FORMAT && parsed.separated === false
  } catch {
    return false
  }
}

/**
 * Separate history is the default: on whenever the own home holds a usable
 * sign-in, unless the person explicitly chose shared history. Without that
 * sign-in Codevalanche stays on the shared default rather than signing out.
 */
export function isCodevalancheDesktopCodexHistorySeparated(env: Env): boolean {
  return hasCodevalancheDesktopOwnCodexSignIn(env) && !readSharedChoice(env)
}

export type CodevalancheDesktopCodexHistorySeparationState = {
  /** The person explicitly chose shared history with the Codex app. */
  readonly sharedChosen: boolean
  /** Codevalanche's own home holds a usable sign-in. */
  readonly ownSignIn: boolean
  /** New conversations run in Codevalanche's own home. */
  readonly separated: boolean
}

export function readCodevalancheDesktopCodexHistorySeparation(env: Env): CodevalancheDesktopCodexHistorySeparationState {
  const sharedChosen = readSharedChoice(env)
  const ownSignIn = hasCodevalancheDesktopOwnCodexSignIn(env)
  return { sharedChosen, ownSignIn, separated: ownSignIn && !sharedChosen }
}

/**
 * Record an explicit choice. `false` shares history with the Codex app again;
 * `true` removes that choice and returns to the default. Neither deletes any
 * history or sign-in.
 */
export function writeCodevalancheDesktopCodexHistorySeparation(
  env: Env,
  separated: boolean,
  now: () => string = () => new Date().toISOString(),
): { ok: true; state: CodevalancheDesktopCodexHistorySeparationState } | { ok: false; code: "unavailable" } {
  const file = separationFile(env)
  if (!file) return { ok: false, code: "unavailable" }
  try {
    if (separated) {
      if (isPlainFile(file)) rmSync(file)
    } else {
      if (existsSync(file) && !isPlainFile(file)) return { ok: false, code: "unavailable" }
      writeFileAtomicDurableSync(file, `${JSON.stringify({ format: SEPARATION_FORMAT, separated: false, chosenAt: now() })}\n`)
    }
  } catch {
    return { ok: false, code: "unavailable" }
  }
  return { ok: true, state: readCodevalancheDesktopCodexHistorySeparation(env) }
}

/** The executor and metadata readers must name the same user-selected home. */
export function resolveCodevalancheDesktopCodexHome(env: Env): string {
  const qa = resolveCodevalancheDesktopQaCodexHome(env)
  if (qa) {
    if (!qa.home) throw new Error("qa_codex_home_invalid")
    return qa.home
  }
  if (env.CODEX_HOME?.trim()) return path.resolve(env.CODEX_HOME)
  if (isCodevalancheDesktopCodexHistorySeparated(env)) return resolveCodevalancheDesktopOwnCodexHome(env)!
  return defaultCodexHome()
}

/**
 * The home one conversation continues in. With separation on, a conversation
 * whose native thread lives only in the shared home keeps continuing there, so
 * its full native history, tools and forks keep working; everything else runs
 * in the own home. `storedHomeIds` are the opaque home digests the thread
 * store already recorded for that conversation.
 */
export function selectCodevalancheDesktopCodexContinuationHome(input: {
  readonly env: Env
  readonly storedHomeIds: ReadonlySet<string>
  readonly homeId: (home: string) => string | null
}): string | null {
  if (resolveCodevalancheDesktopQaCodexHome(input.env) || input.env.CODEX_HOME?.trim() || !isCodevalancheDesktopCodexHistorySeparated(input.env)) return null
  if (input.storedHomeIds.size === 0) return null
  const own = resolveCodevalancheDesktopOwnCodexHome(input.env)
  const ownId = own ? input.homeId(own) : null
  if (ownId && input.storedHomeIds.has(ownId)) return null
  const shared = resolveCodevalancheDesktopSharedCodexHome(input.env)
  const sharedId = shared ? input.homeId(shared) : null
  return sharedId && input.storedHomeIds.has(sharedId) ? shared : null
}
