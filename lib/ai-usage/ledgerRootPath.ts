import { getEnvironment } from '../config/environment.ts'
import path from "node:path"

/**
 * WHERE THE AI USAGE LEDGER (AND ITS FAILURE SPOOL) LIVES — one answer for every
 * writer and reader.
 *
 * Order:
 * 1. `AI_USAGE_LEDGER_ROOT` / `AI_USAGE_SPOOL_ROOT` when set (lanes, probes,
 *    operators choose their own location on purpose).
 * 2. Under the desktop profile, `CODEVALANCHE_DESKTOP_USER_DATA_DIR`, when it is
 *    an absolute path. The desktop shell always sets it.
 * 3. `<cwd>/.creator/...` — the historical default, kept for a plain server.
 *
 * Why step 2 exists: the packaged sidecar runs with its cwd inside the install
 * directory (`resources/app/.next/standalone`, `server.js` does
 * `process.chdir(__dirname)`), and every update moves that payload aside. With
 * only step 3, every recorded run was appended into the install folder and
 * discarded at the next update, so Settings › Profile read an empty ledger
 * ("0 Lifetime tokens", no models, no threads) after real use. Every other
 * durable store (agent events, audit chain, workspaces) already lives under
 * the profile; the usage ledger now does too.
 */
export function resolveAiUsageLedgerRootPath(
  env: NodeJS.ProcessEnv = getEnvironment(),
  cwd: string = process.cwd(),
): string {
  return resolveAiUsageDataRoot(env.AI_USAGE_LEDGER_ROOT, env, cwd, "ai-usage-ledger")
}

/** The recorder failure spool's root; same order as the ledger, own leaf. */
export function resolveAiUsageSpoolRootPath(
  env: NodeJS.ProcessEnv = getEnvironment(),
  cwd: string = process.cwd(),
): string {
  return resolveAiUsageDataRoot(env.AI_USAGE_SPOOL_ROOT, env, cwd, "ai-usage-spool")
}

function resolveAiUsageDataRoot(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
  leaf: string,
): string {
  const configured = explicit?.trim()
  if (configured) return path.resolve(/*turbopackIgnore: true*/ cwd, configured)
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (userDataDir && path.isAbsolute(userDataDir)) {
    return path.join(/*turbopackIgnore: true*/ userDataDir, leaf)
  }
  return path.join(/*turbopackIgnore: true*/ cwd, ".creator", leaf)
}
