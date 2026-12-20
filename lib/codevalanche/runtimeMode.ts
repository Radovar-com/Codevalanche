import { getEnvironment } from '../config/environment.ts'
/**
 * The one sanctioned way to ask "was a development runtime explicitly declared?".
 *
 * WHY THIS EXISTS. On 2026-08-06 a live authentication bypass (PLB-2) was closed
 * whose fence was believed to be "development only":
 *
 *     NODE_ENV !== "production" && CODEVALANCHE_AUTH_PREVIEW_BYPASS === "true"
 *
 * An UNSET `NODE_ENV` satisfies `!== "production"`. The fence was therefore never
 * "development only" — it was "anywhere NODE_ENV is not literally the string
 * production", which includes a bare `node` process, a test runner, a spawned
 * child that did not inherit it, and a sidecar started without it. The bypass was
 * reproduced returning HTTP 200 with `globalRoles: ["owner","tenant_admin"]` for a
 * caller presenting no session, with NODE_ENV merely absent.
 *
 * THE RULE. A gate must require an explicit POSITIVE signal that development is
 * intended. The absence of production is not that signal, and neither
 * `!== "production"` nor `=== "production"` (used as "am I hardened?") supplies it:
 * both treat an unset NODE_ENV as development.
 *
 * WHY "test" COUNTS. `node --test` does not set NODE_ENV, so a test process is
 * indistinguishable from any other unset-NODE_ENV process and must be treated as
 * untrusted for this purpose. A runtime that wants the development path must say
 * so — `NODE_ENV=development` or `NODE_ENV=test`. Both are explicit declarations;
 * neither can be produced by forgetting to set anything.
 *
 * WHAT THIS IS NOT. This is not an authorization decision on its own. It is the
 * *environment half* of a compound gate whose other half is an explicit opt-in
 * flag. Never use it as the only condition guarding a security decision.
 */

export type CodevalancheRuntimeModeEnv = {
  NODE_ENV?: string | undefined
}

/**
 * True only when the runtime has explicitly declared itself a development or test
 * runtime. Unset, empty, "production", and any unrecognised value all return
 * false, so an unexpected value denies rather than widens.
 */
export function isCodevalancheDevelopmentRuntime(
  env: CodevalancheRuntimeModeEnv | NodeJS.ProcessEnv | Record<string, string | undefined> = getEnvironment(),
): boolean {
  const declared = env?.NODE_ENV
  return declared === "development" || declared === "test"
}

// There is deliberately NO `isCodevalancheProductionRuntime` companion. One was
// written and deleted before this landed: nothing called it, and PLB-3 is this
// repository's own record of what an exported-but-unread seam costs — a promise
// in the type signature that no runtime keeps. "Must this be treated as
// production?" is `!isCodevalancheDevelopmentRuntime(env)`, written at the call site
// where a reader can see which branch it guards.
