import { truncateCodevalancheText } from "../text/codevalancheTextBoundary.ts"
/**
 * A task that belongs to no project still needs somewhere real to run.
 *
 * EVERY PROJECTLESS TASK GETS ITS OWN WORKSPACE, and it is created for the user
 * rather than asked about. Two things follow from that, and both are decisions
 * rather than conveniences:
 *
 *  1. NO LOCATION PROMPT, AND NO SETTING FOR ONE. This module never produces a
 *     `rootDir`. `createCodevalancheWorkspace` places a workspace under the
 *     app's own storage root when none is supplied, which is what makes the
 *     directory app-managed: it is Codevalanche's data, in Codevalanche's
 *     folder, cleaned up by Codevalanche. A "Projectless task folder" preference
 *     would turn an implementation detail into a support surface — every
 *     answer the user could give is one that can later be moved, deleted, or
 *     put on a disconnected drive, and the task would then fail for a reason
 *     they configured months earlier. There is deliberately no such setting.
 *
 *  2. ISOLATED PER TASK, not one shared bucket. Two unrelated tasks sharing a
 *     directory share a git state, a file tree and an agent's blast radius; one
 *     task's `rm` becomes another task's missing work. A workspace each is the
 *     only arrangement in which "this task went wrong" stays contained.
 *
 * THE BINDING IS STORED, NOT INFERRED. The conversation records the exact
 * workspace id and root it was bound to. Re-deriving the workspace from the task
 * name later would find a different directory the moment the task is renamed,
 * and the user's work would appear to vanish while sitting untouched on disk.
 */

export type CodevalancheProjectlessTaskBinding = {
  /** The conversation this workspace was created for. */
  readonly conversationId: string
  readonly workspaceId: string
  /** Snapshot of where it was placed. Display and diagnosis only. */
  readonly workspaceRootDir: string
  /** Always true: this marks a workspace Codevalanche created and owns. */
  readonly managed: true
}

/** Name prefix for app-managed task workspaces. Recognisable in any picker. */
const CODEVALANCHE_PROJECTLESS_TASK_WORKSPACE_PREFIX = "Task"

const MAX_TASK_TITLE_IN_NAME = 48

/**
 * The workspace name for a projectless task.
 *
 * The task's own title leads, so the folder is recognisable, and a short id
 * suffix keeps two tasks called "Fix the build" from colliding into one slug.
 * A title that is empty or entirely punctuation degrades to the prefix plus the
 * suffix rather than to a blank name the schema would refuse.
 */
export function buildCodevalancheProjectlessTaskWorkspaceName(input: {
  readonly title: string
  readonly conversationId: string
}): string {
  const title = truncateCodevalancheText(input.title.replace(/\s+/g, " ").trim(), MAX_TASK_TITLE_IN_NAME).trim()
  const suffix = input.conversationId.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "task"
  return title
    ? `${CODEVALANCHE_PROJECTLESS_TASK_WORKSPACE_PREFIX}: ${title} (${suffix})`
    : `${CODEVALANCHE_PROJECTLESS_TASK_WORKSPACE_PREFIX} ${suffix}`
}

export type CodevalancheProjectlessTaskWorkspacePlan =
  /** Already bound. Nothing is created; the existing binding is authoritative. */
  | { readonly kind: "bound"; readonly binding: CodevalancheProjectlessTaskBinding }
  /**
   * Create one. `rootDir` is ABSENT on purpose — see the module comment: the
   * workspace store places it under the app's storage root, which is what makes
   * "no prompt for a location" true rather than merely unimplemented.
   */
  | {
      readonly kind: "create"
      readonly conversationId: string
      readonly name: string
      readonly templateId: "general_code_project"
    }
  /**
   * The binding names a workspace that is no longer there. Codevalanche does NOT
   * silently create a replacement and carry on: the conversation's history is
   * bound to a workspace id, and re-binding it to a fresh empty directory would
   * present an empty task as a working one. The caller surfaces this.
   */
  | {
      readonly kind: "binding_broken"
      readonly binding: CodevalancheProjectlessTaskBinding
    }

export function planCodevalancheProjectlessTaskWorkspace(input: {
  readonly conversationId: string
  readonly title: string
  readonly binding: CodevalancheProjectlessTaskBinding | null
  /** Live workspace ids, so a stale binding is detected rather than trusted. */
  readonly existingWorkspaceIds: readonly string[]
}): CodevalancheProjectlessTaskWorkspacePlan {
  if (input.binding) {
    return input.existingWorkspaceIds.includes(input.binding.workspaceId)
      ? { kind: "bound", binding: input.binding }
      : { kind: "binding_broken", binding: input.binding }
  }
  return {
    kind: "create",
    conversationId: input.conversationId,
    name: buildCodevalancheProjectlessTaskWorkspaceName({
      title: input.title,
      conversationId: input.conversationId,
    }),
    templateId: "general_code_project",
  }
}

export function buildCodevalancheProjectlessTaskBinding(input: {
  readonly conversationId: string
  readonly workspaceId: string
  readonly workspaceRootDir: string
}): CodevalancheProjectlessTaskBinding {
  return {
    conversationId: input.conversationId,
    workspaceId: input.workspaceId,
    workspaceRootDir: input.workspaceRootDir,
    managed: true,
  }
}

export function normalizeCodevalancheProjectlessTaskBinding(
  input: unknown,
): CodevalancheProjectlessTaskBinding | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const raw = input as Record<string, unknown>
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId.trim() : ""
  const workspaceId = typeof raw.workspaceId === "string" ? raw.workspaceId.trim() : ""
  // `managed` must be explicitly true. A binding that does not claim to be
  // app-managed is a binding to somebody's real project, and treating it as a
  // disposable task workspace is exactly the mistake that deletes real work.
  if (!conversationId || !workspaceId || raw.managed !== true) return null
  return {
    conversationId,
    workspaceId,
    workspaceRootDir: typeof raw.workspaceRootDir === "string" ? raw.workspaceRootDir.trim() : "",
    managed: true,
  }
}

/**
 * Whether a workspace is one of these app-managed task workspaces.
 *
 * Answered from the BINDINGS, never from the name. The name is a display
 * convenience the user is free to change, and a project someone happened to
 * call "Task: notes" must never be classified as disposable app data.
 */
export function isCodevalancheProjectlessTaskWorkspace(
  workspaceId: string,
  bindings: readonly CodevalancheProjectlessTaskBinding[],
): boolean {
  return bindings.some((binding) => binding.workspaceId === workspaceId)
}
