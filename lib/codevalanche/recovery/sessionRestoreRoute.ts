import { getEnvironment } from '../../config/environment.ts'
/**
 * Which project and conversation to open when Codevalanche starts with no route.
 *
 * Read on the server, before the page renders, so a returning user lands on
 * their last session directly instead of watching a default workspace paint and
 * then get replaced. A client-side redirect would work but the flash is the
 * whole difference between "it remembered" and "it forgot, then remembered".
 *
 * An explicit URL always wins. A deep link, a notification, or the user going
 * somewhere on purpose must never be overridden by what they were doing last
 * time -- restoring is a default, not a redirect.
 */
import { resolveCodevalancheRecoveryPaths, type CodevalancheRecoveryEnv } from "./sessionRecoveryRuntime.ts"
import { createCodevalancheSessionSnapshotStore } from "./sessionSnapshotStore.ts"

type StoredRoute = { workspaceId: string | null; conversationId: string | null } | null
type LoadSnapshot = () => StoredRoute | Promise<StoredRoute>

export type CodevalancheSessionRestoreRoute = {
  readonly workspaceId: string | undefined
  readonly conversationId: string | undefined
  /** True when either value came from the durable record rather than the URL. */
  readonly restored: boolean
}

export async function resolveCodevalancheSessionRestoreRoute(input: {
  requestedWorkspaceId?: string
  requestedConversationId?: string
  env?: CodevalancheRecoveryEnv
  /**
   * The active profile. Profiles share the recovery root; a record another
   * account wrote is not this account's last session and reads as absent.
   */
  tenantId?: string
  /**
   * The projects that actually exist right now.
   *
   * A restored pointer is Codevalanche's choice, not the user's, and the route
   * resolvers downstream cannot tell the two apart — so a project deleted since
   * last session turned the next launch into "Project could not be found", a
   * dead end manufactured by Codevalanche's own stale record. Knowing what exists is
   * what lets a restore DEGRADE rather than fail.
   *
   * Omitted, or empty, means "not known" rather than "nothing exists": a caller
   * that could not read the list must not have its restore silently deleted.
   */
  knownWorkspaceIds?: readonly string[]
  /**
   * True when `knownWorkspaceIds` is the COMPLETE list — the caller listed
   * the registry and it answered, even if it answered with nothing. An empty
   * list on its own still means "not known" (see above); this flag is what
   * lets an empty registry drop a stale pointer instead of restoring it into
   * a project that no longer exists and redirecting to itself forever.
   */
  knownWorkspaceIdsComplete?: boolean
  /** Injectable so the restore path is testable without a user-data root. */
  loadSnapshot?: LoadSnapshot
}): Promise<CodevalancheSessionRestoreRoute> {
  const requestedWorkspaceId = input.requestedWorkspaceId?.trim() || undefined
  const requestedConversationId = input.requestedConversationId?.trim() || undefined

  // An explicit workspace means the user asked for somewhere specific. Even if
  // they gave no conversation, filling one in from a different workspace's
  // session would open a conversation that does not belong to where they are.
  if (requestedWorkspaceId) {
    return { workspaceId: requestedWorkspaceId, conversationId: requestedConversationId, restored: false }
  }

  const stored = await readStoredRoute(input)
  if (!stored?.workspaceId) {
    return { workspaceId: undefined, conversationId: requestedConversationId, restored: false }
  }

  // The stored project is gone. Drop the whole pointer — including the
  // conversation, which belonged to that project and would otherwise be carried
  // into a different one — and let the ordinary "just open something" default
  // run. The user gets their sidebar and a live project instead of an error.
  const known = input.knownWorkspaceIds
  if (known && (known.length > 0 || input.knownWorkspaceIdsComplete) && !known.includes(stored.workspaceId)) {
    return { workspaceId: undefined, conversationId: requestedConversationId, restored: false }
  }

  return {
    workspaceId: stored.workspaceId,
    conversationId: requestedConversationId ?? stored.conversationId ?? undefined,
    restored: true,
  }
}

async function readStoredRoute(input: {
  env?: CodevalancheRecoveryEnv
  tenantId?: string
  loadSnapshot?: LoadSnapshot
}): Promise<StoredRoute> {
  if (input.loadSnapshot) {
    try {
      return await input.loadSnapshot()
    } catch {
      return null
    }
  }
  try {
    const paths = resolveCodevalancheRecoveryPaths(input.env ?? getEnvironment())
    if (!paths.recoveryRoot) return null
    const load = await createCodevalancheSessionSnapshotStore({
      rootDir: paths.recoveryRoot,
      tenantId: input.tenantId ?? null,
    }).loadAsync()
    if (load.state !== "loaded" && load.state !== "recovered") return null
    return {
      workspaceId: load.snapshot.project?.workspaceId ?? null,
      conversationId: load.snapshot.conversationId,
    }
  } catch {
    // Restoring is a convenience. It must never be the reason the studio fails
    // to render at all.
    return null
  }
}
