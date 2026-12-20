import { getEnvironment } from '../../config/environment.ts'
export type WorkspaceDurabilityFailpoint =
  | "mid-journal"
  | "mid-content-loop"
  | "after-content-before-manifest"
  | "mid-legacy-metadata-copy"
  | "mid-legacy-metadata-copy-error"

export const WORKSPACE_DURABILITY_FAILPOINT_ENV = "CODEVALANCHE_WORKSPACE_DURABILITY_FAILPOINT"
export const WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE = 88
export const WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_ENV =
  "CODEVALANCHE_WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_BYTES"

/**
 * Test-only capacity simulation for the destructive-migration preflights,
 * gated exactly like the durability failpoints above: inert unless
 * NODE_ENV === "test".
 *
 * There is deliberately NO function parameter for this. The free-space gate
 * used to hang off an optional injectable dependency on a public exported
 * signature, which is the F-W8-3b forgeable-input class: a second call site
 * passing `async () => 2n ** 62n` deletes the gate while every test stays
 * green. A caller cannot forge an argument that does not exist.
 */
export function resolveWorkspaceMigrationSimulatedFreeSpaceBytes(
  env: NodeJS.ProcessEnv = getEnvironment(),
): bigint | null {
  if (env.NODE_ENV !== "test") return null
  const raw = env[WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_ENV]
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!/^[0-9]+$/.test(trimmed)) return null
  return BigInt(trimmed)
}

export function isWorkspaceDurabilityFailpointEnabled(
  failpoint: WorkspaceDurabilityFailpoint,
  env: NodeJS.ProcessEnv = getEnvironment(),
) {
  return env.NODE_ENV === "test" && env[WORKSPACE_DURABILITY_FAILPOINT_ENV] === failpoint
}

export async function maybeTriggerWorkspaceDurabilityFailpoint(
  failpoint: WorkspaceDurabilityFailpoint,
) {
  if (!isWorkspaceDurabilityFailpointEnabled(failpoint)) {
    return
  }

  await Promise.resolve()
  process.exit(WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE)
}

/**
 * The THROWING twin of the failpoint above, gated identically and inert outside
 * NODE_ENV === "test".
 *
 * Why both shapes exist. `maybeTriggerWorkspaceDurabilityFailpoint` kills the
 * process, which is the only honest way to prove "an interrupted write leaves a
 * recoverable state" — a killed process cannot run a finally block. But it is
 * useless for proving the OTHER half of the contract: that a migration which
 * fails in flight tells the user what was copied, what was not, and what to do.
 * That report is produced by a catch on the copy loop, and a process that has
 * already exited never reaches a catch.
 *
 * The in-flight window this simulates is real and not otherwise reachable from
 * a test: every source file is proven readable by the preflight, so the only
 * way a read still fails during the copy is that something locked, replaced or
 * removed it in the gap between the preflight and the copy loop. That race
 * cannot be scheduled deterministically from outside the process, so the seam
 * is placed inside it. The error carries `code: "EBUSY"` because that is the
 * errno the measured win32 lock actually produces at this exact call site.
 *
 * Same anti-forgery shape as the free-space simulation above: no function
 * parameter, env only, test-mode only. A caller cannot forge an argument that
 * does not exist.
 */
export async function maybeThrowWorkspaceDurabilityFailpoint(
  failpoint: WorkspaceDurabilityFailpoint,
) {
  if (!isWorkspaceDurabilityFailpointEnabled(failpoint)) {
    return
  }

  await Promise.resolve()
  const error = new Error(
    `EBUSY: resource busy or locked (simulated at the ${failpoint} failpoint)`,
  ) as NodeJS.ErrnoException
  error.code = "EBUSY"
  throw error
}
