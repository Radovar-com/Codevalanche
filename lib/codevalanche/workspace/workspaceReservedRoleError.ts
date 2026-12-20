/**
 * The refusal a caller gets for claiming a workspace is task storage when it
 * is not.
 *
 * Its own class, and its own file, for two reasons. The conversations route
 * classifies its failures by matching the message text (`/not found|ENOENT/i`
 * -> 404, everything else -> 500), and a guard that landed in the 500 bucket
 * would read to the caller as "Codevalanche broke" rather than "that is not
 * something you may ask for". And this module is imported by the route, which
 * must not drag the workspace store's `node:fs` graph in behind it.
 *
 * 409, not 400: the request is well-formed, and it is the STATE of the named
 * workspace — someone's real project — that makes it impossible.
 */

const CODEVALANCHE_WORKSPACE_NOT_RESERVED_TASK_STORAGE = "workspace_is_not_reserved_task_storage"

export class CodevalancheWorkspaceReservedRoleError extends Error {
  readonly code = CODEVALANCHE_WORKSPACE_NOT_RESERVED_TASK_STORAGE
  readonly status = 409

  constructor(workspaceId: string) {
    super(
      `Workspace ${workspaceId} is a project, not Codevalanche's own task storage, `
        + "so a conversation in it cannot be recorded as a projectless task.",
    )
    this.name = "CodevalancheWorkspaceReservedRoleError"
  }
}
