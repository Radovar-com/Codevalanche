import { getEnvironment } from '../../config/environment.ts'
export type WorkspaceDurabilityFailpoint =
  | "mid-journal"
  | "mid-content-loop"
  | "after-content-before-manifest"
  | "mid-legacy-metadata-copy"
  | "mid-legacy-metadata-copy-error"

const WORKSPACE_DURABILITY_FAILPOINT_ENV = "CODEVALANCHE_WORKSPACE_DURABILITY_FAILPOINT"
const WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE = 88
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

