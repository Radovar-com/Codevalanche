/**
 * R05 / H-L5-01 — which provider key in the sidecar environment the APP put
 * there, and what the user's own environment held before it did.
 *
 * THE DEFECT. The shell injects the keys saved in Settings > AI Providers into
 * the sidecar under the SAME names a user exports (`ANTHROPIC_API_KEY`), and a
 * reload writes them straight into `process.env`. The Claude subscription
 * child inherited that environment, so a run verified and shown as
 * "subscription" left with the saved key: billed per token, and readable by
 * every command the model ran.
 *
 * THE OWNER'S BINDING. The subscription and the app's key are separate. A key
 * the APP saved never reaches a subscription child. A key the USER put in
 * their own environment does: Codevalanche is a faithful front-end and never
 * strips the user's native environment.
 *
 * HOW PROVENANCE TRAVELS.
 *   - The NAME of every app-owned key is listed in the shell's runtime delta
 *     (`CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA`, `added`): by the shell at boot
 *     (`overlay_app_provided_credentials` in `sidecar.rs`) and by
 *     `markCodevalancheDesktopAppProvidedCredential` on every reload. The delta
 *     is a string IN the environment, so every copy of the environment carries
 *     it, and withholding never depends on the private state below.
 *   - The user's ORIGINAL value, when a reload overwrites or clears a key the
 *     user had exported, is kept only in this module's private WeakMap, keyed
 *     by the environment object and shared with real copies of it. It is never
 *     put on a global, a Symbol, the delta or a log, and no function returns
 *     it: it is only ever written back into a child environment. If that
 *     custody is ever missing, the app key is still withheld and the user's key
 *     comes back at the next launch; it fails toward the subscription, never
 *     toward the app key.
 */

import { CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV } from "./codevalancheDesktopSidecarLaunchEnvironment.ts"

type CodevalancheDesktopEnvironment = Record<string, string | undefined>
/** The user's own spelling and value, or `null` when the key was never theirs. */
type CodevalancheDesktopNativeCredentialOrigin = { readonly name: string; readonly value: string } | null

type CodevalancheDesktopShellEnvDelta = { v: 1; added: string[] } & Record<string, unknown>

const custodies = new WeakMap<object, Map<string, CodevalancheDesktopNativeCredentialOrigin>>()

function sameEnvName(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right
}

function namesOf(environment: CodevalancheDesktopEnvironment, name: string): string[] {
  return Object.keys(environment).filter((key) => sameEnvName(key, name))
}

function readShellEnvDelta(environment: CodevalancheDesktopEnvironment): CodevalancheDesktopShellEnvDelta | null {
  const raw = namesOf(environment, CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV).map((key) => environment[key]).find(Boolean)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.added) || !parsed.original || typeof parsed.original !== "object") return null
    return { ...parsed, v: 1, added: parsed.added.filter((name): name is string => typeof name === "string") }
  } catch {
    return null
  }
}

/** True when the delta declares this key the app's (boot store or reload). */
function isCodevalancheDesktopAppProvidedCredential(environment: CodevalancheDesktopEnvironment, envVar: string): boolean {
  return readShellEnvDelta(environment)?.added.some((name) => sameEnvName(name, envVar)) ?? false
}

/**
 * Called by the reload BEFORE it writes or clears `envVar`. The first time a
 * key the user had exported is touched, its original stays in private custody;
 * a key the shell already declared app-owned has no original to keep. The
 * delta gains the name once and never a value. A delta this build cannot read
 * is replaced by one it can, which the harness base treats exactly as it
 * treats an unreadable one: it undoes nothing else.
 */
export function markCodevalancheDesktopAppProvidedCredential(environment: CodevalancheDesktopEnvironment, envVar: string): void {
  const delta: CodevalancheDesktopShellEnvDelta = readShellEnvDelta(environment) ?? { v: 1, added: [], original: {} }
  const alreadyAppOwned = delta.added.some((name) => sameEnvName(name, envVar))
  let custody = custodies.get(environment)
  if (!custody) {
    custody = new Map()
    custodies.set(environment, custody)
  }
  if (!custody.has(envVar)) {
    const nativeName = alreadyAppOwned ? undefined : namesOf(environment, envVar).find((key) => typeof environment[key] === "string")
    custody.set(envVar, nativeName ? { name: nativeName, value: environment[nativeName] as string } : null)
  }
  if (!alreadyAppOwned) delta.added.push(envVar)
  for (const key of namesOf(environment, CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV)) delete environment[key]
  environment[CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA_ENV] = JSON.stringify(delta)
}

/** A real copy of an environment keeps the custody of the one it was copied from. */
export function inheritCodevalancheDesktopProviderCredentialCustody<T extends object>(source: object, target: T): T {
  const custody = custodies.get(source)
  if (custody) custodies.set(target, custody)
  return target
}

/**
 * At a subscription child's boundary: an app-owned `envVar` is removed in
 * every spelling, and the user's own original, if the app overwrote one, is
 * put back exactly as it was. A key the delta does not declare is the user's
 * and is left alone.
 */
export function withholdCodevalancheDesktopAppProvidedCredential(
  source: CodevalancheDesktopEnvironment,
  target: Record<string, string>,
  envVar: string,
): void {
  if (!isCodevalancheDesktopAppProvidedCredential(source, envVar)) return
  for (const key of namesOf(target, envVar)) delete target[key]
  const origin = custodies.get(source)?.get(envVar)
  if (origin) target[origin.name] = origin.value
}
