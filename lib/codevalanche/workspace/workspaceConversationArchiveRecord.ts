/**
 * Why a conversation is archived, when, and exactly where it came from.
 *
 * ARCHIVE IS A FLAG, NOT A MOVE. Nothing in this module — and nothing that
 * writes what it describes — relocates, copies or deletes a byte. Archiving sets
 * `archived: true` on the conversation's ledger row and records this provenance
 * next to it; the messages, the run history and every file in the workspace stay
 * exactly where they were. That is what makes unarchive a flag flip rather than
 * a restore-from-somewhere, and it is why "Unarchive selected" can be the only
 * bulk action the archive offers.
 *
 * THE RECORD EXISTS BECAUSE `updatedAt` CANNOT ANSWER THIS. `updatedAt` is
 * rewritten by every mutation, including marking a conversation read, so it
 * cannot say when something was archived and it certainly cannot say why. A UI
 * that showed `updatedAt` as "archived at" would be confidently wrong the first
 * time anything touched the row afterwards.
 *
 * THE ORIGIN IS COPIED, NOT REFERENCED. `originWorkspaceName` and
 * `originWorkspaceRootDir` are a SNAPSHOT taken at archive time. The workspace
 * they name may be deleted or moved before anybody opens the archive, and the
 * whole point of the snapshot is to be able to say "this came from Alpha at
 * C:\projects\alpha, which is not there any more" instead of showing a blank
 * row. `originWorkspaceId` stays the ONLY thing a restore is allowed to act on:
 * a name or a path that happens to match some other project is a coincidence,
 * not a destination.
 */

import type {
  CodevalancheWorkspaceConversationArchiveReason,
  CodevalancheWorkspaceConversationArchiveRecord,
} from "./schemas/workspaceConversationArchiveSchema.ts"

export type {
  CodevalancheWorkspaceConversationArchiveReason,
  CodevalancheWorkspaceConversationArchiveRecord,
} from "./schemas/workspaceConversationArchiveSchema.ts"

const MAX_ORIGIN_TEXT = 4_096

function readText(value: unknown, max = MAX_ORIGIN_TEXT): string {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function readIsoTimestamp(value: unknown): string | null {
  const text = readText(value, 64)
  if (!text) return null
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

/**
 * Read a persisted record, or null.
 *
 * NULL IS A FIRST-CLASS ANSWER, not a failure to be papered over. Conversations
 * archived before this record existed have no provenance, and inventing one
 * ("archived just now, manually") would put a fabricated sentence in front of
 * the user on the exact screen whose job is to explain what happened. The UI
 * says "Archived — reason not recorded" instead.
 */
export function normalizeWorkspaceConversationArchiveRecord(
  input: unknown,
): CodevalancheWorkspaceConversationArchiveRecord | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const raw = input as Record<string, unknown>
  const archivedAt = readIsoTimestamp(raw.archivedAt)
  const originWorkspaceId = readText(raw.originWorkspaceId, 128)
  // Without a timestamp or an origin the record cannot do either of its two
  // jobs, so it is not a partial record — it is not a record.
  if (!archivedAt || !originWorkspaceId) return null
  const reason: CodevalancheWorkspaceConversationArchiveReason =
    raw.reason === "auto_inactive" ? "auto_inactive" : "manual"
  const rawDays = raw.inactiveDays
  const inactiveDays = reason === "auto_inactive"
    && typeof rawDays === "number"
    && Number.isFinite(rawDays)
    && rawDays > 0
    ? Math.trunc(rawDays)
    : null
  return {
    archivedAt,
    reason,
    inactiveDays,
    originWorkspaceId,
    originWorkspaceName: readText(raw.originWorkspaceName, 200),
    originWorkspaceRootDir: readText(raw.originWorkspaceRootDir),
    originProjectless: raw.originProjectless === true,
  }
}

export function buildWorkspaceConversationArchiveRecord(input: {
  readonly archivedAt: string
  readonly reason: CodevalancheWorkspaceConversationArchiveReason
  readonly inactiveDays?: number | null
  readonly originWorkspaceId: string
  readonly originWorkspaceName: string
  readonly originWorkspaceRootDir: string
  readonly originProjectless: boolean
}): CodevalancheWorkspaceConversationArchiveRecord | null {
  return normalizeWorkspaceConversationArchiveRecord({
    ...input,
    inactiveDays: input.inactiveDays ?? null,
  })
}

// ---------------------------------------------------------------------------
// Restoring: where a row is allowed to go back to
// ---------------------------------------------------------------------------

export type CodevalancheArchiveRestoreProject = {
  readonly id: string
  readonly name: string
  readonly rootDir: string
}

/**
 * The answer to "can this be unarchived, and to where".
 *
 * `project_missing` is a REFUSAL, and that is the load-bearing arm. When the
 * workspace the row came from is gone, there is no correct destination: putting
 * the conversation into the nearest project by name would attach somebody's
 * history to a project they never wrote it in, and it would look like it had
 * always been there. Codevalanche says the project is missing and leaves the row
 * archived, with every byte still on disk.
 */
export type CodevalancheArchiveRestoreTarget =
  | { readonly kind: "ready"; readonly workspaceId: string }
  /**
   * The same project record, at a different path than the one recorded. The
   * binding is the workspace id, so restoring is correct — but the UI must say
   * the path changed rather than silently showing a stale one.
   */
  | {
      readonly kind: "moved"
      readonly workspaceId: string
      readonly recordedRootDir: string
      readonly currentRootDir: string
    }
  | {
      readonly kind: "project_missing"
      readonly recordedWorkspaceId: string
      readonly recordedWorkspaceName: string
      readonly recordedRootDir: string
    }
  /** Archived before provenance existed: the live workspace is the only fact. */
  | { readonly kind: "unrecorded_origin"; readonly workspaceId: string }

export function resolveCodevalancheArchiveRestoreTarget(input: {
  /** The workspace the row is listed under right now. */
  readonly currentWorkspaceId: string
  readonly record: CodevalancheWorkspaceConversationArchiveRecord | null
  readonly projects: readonly CodevalancheArchiveRestoreProject[]
}): CodevalancheArchiveRestoreTarget {
  if (!input.record) return { kind: "unrecorded_origin", workspaceId: input.currentWorkspaceId }
  const record = input.record
  const project = input.projects.find((candidate) => candidate.id === record.originWorkspaceId)
  if (!project) {
    return {
      kind: "project_missing",
      recordedWorkspaceId: record.originWorkspaceId,
      recordedWorkspaceName: record.originWorkspaceName,
      recordedRootDir: record.originWorkspaceRootDir,
    }
  }
  if (record.originWorkspaceRootDir && project.rootDir !== record.originWorkspaceRootDir) {
    return {
      kind: "moved",
      workspaceId: project.id,
      recordedRootDir: record.originWorkspaceRootDir,
      currentRootDir: project.rootDir,
    }
  }
  return { kind: "ready", workspaceId: project.id }
}

export function isCodevalancheArchiveRestoreTargetRestorable(
  target: CodevalancheArchiveRestoreTarget,
): boolean {
  return target.kind !== "project_missing"
}
