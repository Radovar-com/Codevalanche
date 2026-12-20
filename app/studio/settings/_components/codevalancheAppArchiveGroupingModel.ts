import { resolveCodevalancheFormattingLocale } from "../../../../lib/localization/codevalancheLocaleCatalog.ts"
import { resolveCodevalancheHourCycleOptions, type CodevalancheTimePresentation } from "../../../../lib/localization/codevalancheTimeFormat.ts"
import { normalizeConversationSearchNeedle } from "../../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
/** Archive rows retain their recorded origin; destructive actions stay scoped to one group. */

// Relative, with explicit extensions: this module is imported directly by
// `node --test`, which has no `@/` alias to resolve.
import {
  describeCodevalancheArchiveReasonMessage,
  type CodevalancheArchiveReasonMessage,
} from "../../../../lib/desktop/automations/index.ts"
import {
  isCodevalancheArchiveRestoreTargetRestorable,
  resolveCodevalancheArchiveRestoreTarget,
  type CodevalancheArchiveRestoreProject,
  type CodevalancheArchiveRestoreTarget,
  type CodevalancheWorkspaceConversationArchiveRecord,
} from "../../../../lib/codevalanche/workspace/workspaceConversationArchiveRecord.ts"

export const CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID = "codevalanche:projectless-tasks"

export type CodevalancheAppArchiveSortKey = "newest" | "oldest" | "title"

export const CODEVALANCHE_APP_ARCHIVE_SORT_KEYS: readonly CodevalancheAppArchiveSortKey[] = [
  "newest",
  "oldest",
  "title",
]

export type CodevalancheAppArchiveSource = {
  /** The workspace the row is currently listed under. */
  readonly workspaceId: string
  readonly workspaceName: string
  readonly workspaceRootDir: string
  /** Registry marker state from the sidecar catalog, not inferred in the browser. */
  readonly removedFromRegistry?: boolean
  readonly conversationId: string
  readonly title: string
  readonly createdAt?: string
  readonly recap?: string
  readonly fileNames?: readonly string[]
  /** Null for rows archived before provenance was recorded. */
  readonly archiveRecord: CodevalancheWorkspaceConversationArchiveRecord | null
  /** Fallback timestamp when no record exists. Shown as "last changed". */
  readonly updatedAt: string
}

export type CodevalancheAppArchiveRow = {
  readonly key: string
  readonly workspaceId: string
  readonly conversationId: string
  readonly title: string
  readonly recap: string
  readonly fileNames: readonly string[]
  readonly namesake: boolean
  readonly dateLabel: string
  readonly createdLabel: string
  readonly searchText: string
  /** The group this row belongs to: its ORIGIN project, or the task group. */
  readonly groupId: string
  readonly projectName: string
  readonly projectRootDir: string
  readonly projectless: boolean
  /** Null when nothing recorded it; the UI says so rather than guessing. */
  readonly archivedAt: string | null
  /** Shown when `archivedAt` is null: the row's last known change. */
  readonly lastChangedAt: string
  readonly reason: CodevalancheArchiveReasonMessage
  readonly restoreTarget: CodevalancheArchiveRestoreTarget
  readonly restorable: boolean
}

type CodevalancheAppArchiveGroup = {
  readonly id: string
  readonly kind: "project" | "projectless"
  /** Empty for the projectless group, whose heading is a localized string. */
  readonly projectName: string
  readonly projectRootDir: string
  /** True when the origin project is not among the live projects any more. */
  readonly missing: boolean
  readonly count: number
  readonly rows: readonly CodevalancheAppArchiveRow[]
}

export type CodevalancheAppArchiveView = {
  readonly groups: readonly CodevalancheAppArchiveGroup[]
  /** Every group present in the data, for the "All projects" filter menu. */
  readonly filterOptions: readonly {
    readonly id: string
    readonly kind: "project" | "projectless"
    readonly projectName: string
    readonly missing: boolean
    readonly count: number
  }[]
  readonly totalCount: number
  /** Rows the current search and filter are hiding. Shown, never silent. */
  readonly hiddenCount: number
}

function readTimestamp(value: string | null): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Turn ledger rows into display rows.
 *
 * `projects` is the LIVE project list. It decides only two things: whether the
 * origin project still exists, and where an unarchive is allowed to go. It never
 * decides which group a row is shown under — see the module comment.
 */
export function buildCodevalancheAppArchiveRows(input: {
  readonly presentation?: CodevalancheTimePresentation
  readonly sources: readonly CodevalancheAppArchiveSource[]
  readonly projects: readonly CodevalancheArchiveRestoreProject[]
  /** Workspace ids that are app-managed projectless task workspaces. */
  readonly projectlessWorkspaceIds: readonly string[]
}): readonly CodevalancheAppArchiveRow[] {
  const projectless = new Set(input.projectlessWorkspaceIds)
  const clock = input.presentation
  // Reuse a single formatter across the catalog, including the text indexed for local date searches.
  const formatter = clock?.locale ? new Intl.DateTimeFormat(resolveCodevalancheFormattingLocale(clock.locale), {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
    timeZone: clock.timeZone, ...resolveCodevalancheHourCycleOptions(clock.timeFormat),
  }) : null
  const label = (iso?: string) => {
    const time = iso && formatter ? Date.parse(iso) : NaN
    return formatter && Number.isFinite(time) ? formatter.format(time) : ""
  }
  const counts = new Map<string, number>()
  // Detect repeated titles inside their origin group before a search can hide the other copies.
  const groups = input.sources.map((source) => {
    const record = source.archiveRecord
    const originWorkspaceId = record?.originWorkspaceId || source.workspaceId
    const isProjectless = record?.originProjectless === true || projectless.has(originWorkspaceId)
    const groupId = isProjectless ? CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID : originWorkspaceId
    const identity = JSON.stringify([groupId, normalizeConversationSearchNeedle(source.title)])
    counts.set(identity, (counts.get(identity) ?? 0) + 1)
    return { originWorkspaceId, isProjectless, groupId, identity }
  })
  const projects = new Map(input.projects.map(project => [project.id, project]))
  return input.sources.map((source, index) => {
    const { originWorkspaceId, isProjectless, groupId, identity } = groups[index]!
    const record = source.archiveRecord
    const liveSourceWorkspace = projects.get(source.workspaceId)
    const restoreTarget: CodevalancheArchiveRestoreTarget = !record
      && (source.removedFromRegistry === true || !liveSourceWorkspace)
      ? {
          kind: "project_missing",
          recordedWorkspaceId: source.workspaceId,
          recordedWorkspaceName: source.workspaceName,
          recordedRootDir: source.workspaceRootDir,
        }
      : resolveCodevalancheArchiveRestoreTarget({
          currentWorkspaceId: source.workspaceId,
          record,
          projects: input.projects,
        })
    const liveProject = projects.get(originWorkspaceId)
    // Prefer a rename while the origin exists and its recorded name once gone.
    const projectName = liveProject?.name || record?.originWorkspaceName || source.workspaceName
    const namesake = counts.get(identity)! > 1
    const date = record?.archivedAt ?? source.updatedAt
    const created = namesake ? source.createdAt : undefined
    const dateLabel = label(date)
    const createdLabel = label(created)
    const recap = source.recap ?? ""
    const fileNames = source.fileNames ?? []
    const searchText = normalizeConversationSearchNeedle([
      source.title, projectName, recap, ...fileNames, date.slice(0, 10), dateLabel, created?.slice(0, 10), createdLabel,
    ].join(" "))
    return {
      key: `${source.workspaceId}:${source.conversationId}`,
      workspaceId: source.workspaceId,
      conversationId: source.conversationId,
      title: source.title,
      groupId,
      namesake,
      dateLabel,
      createdLabel,
      recap,
      fileNames,
      searchText,
      projectName,
      projectRootDir: liveProject?.rootDir || record?.originWorkspaceRootDir || source.workspaceRootDir,
      projectless: isProjectless,
      archivedAt: record?.archivedAt ?? null,
      lastChangedAt: source.updatedAt,
      reason: describeCodevalancheArchiveReasonMessage(record),
      restoreTarget,
      restorable: isCodevalancheArchiveRestoreTargetRestorable(restoreTarget),
    }
  })
}

function sortRows(
  rows: readonly CodevalancheAppArchiveRow[],
  sortKey: CodevalancheAppArchiveSortKey,
): CodevalancheAppArchiveRow[] {
  return [...rows].sort((left, right) => {
    if (sortKey === "title") {
      // Locale-aware and case-insensitive: an archive sorted by ASCII would put
      // "Zebra" before "apple", which reads as a broken sort, not a strict one.
      const byTitle = left.title.localeCompare(right.title, undefined, { sensitivity: "base" })
      if (byTitle !== 0) return byTitle
      return left.key.localeCompare(right.key)
    }
    // A row with no recorded archive time falls back to its last change, so it
    // still lands somewhere defensible instead of at the very bottom forever.
    const leftAt = readTimestamp(left.archivedAt) || readTimestamp(left.lastChangedAt)
    const rightAt = readTimestamp(right.archivedAt) || readTimestamp(right.lastChangedAt)
    if (leftAt !== rightAt) return sortKey === "oldest" ? leftAt - rightAt : rightAt - leftAt
    return left.key.localeCompare(right.key)
  })
}

export function buildCodevalancheAppArchiveView(input: {
  readonly rows: readonly CodevalancheAppArchiveRow[]
  /** "all", or one group id. */
  readonly projectFilter: string
  readonly query: string
  readonly sortKey: CodevalancheAppArchiveSortKey
}): CodevalancheAppArchiveView {
  const terms = normalizeConversationSearchNeedle(input.query).split(/\s+/u)
  const visible = input.rows.filter((row) =>
    (input.projectFilter === "all" || row.groupId === input.projectFilter)
    && terms.every(term => row.searchText.includes(term)))

  const byGroup = new Map<string, CodevalancheAppArchiveRow[]>()
  for (const row of visible) {
    const bucket = byGroup.get(row.groupId)
    if (bucket) bucket.push(row)
    else byGroup.set(row.groupId, [row])
  }

  const groups: CodevalancheAppArchiveGroup[] = [...byGroup.entries()].map(([groupId, rows]) => {
    const first = rows[0]!
    return {
      id: groupId,
      kind: groupId === CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID ? "projectless" : "project",
      projectName: groupId === CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID ? "" : first.projectName,
      projectRootDir: groupId === CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID ? "" : first.projectRootDir,
      // A group is missing only when EVERY row in it says so, which is the same
      // thing as the origin project being absent: the flag comes from the
      // restore resolution, not from a second lookup that could disagree.
      missing: rows.every((row) => row.restoreTarget.kind === "project_missing"),
      count: rows.length,
      rows: sortRows(rows, input.sortKey),
    }
  })

  // Projects first, alphabetically; the task group always last so it does not
  // move around as projects are added and renamed.
  groups.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "projectless" ? 1 : -1
    const byName = left.projectName.localeCompare(right.projectName, undefined, { sensitivity: "base" })
    return byName !== 0 ? byName : left.id.localeCompare(right.id)
  })

  // Count every group once per query, even when the search hides all its rows.
  const filters = new Map<string, CodevalancheAppArchiveView["filterOptions"][number]>()
  for (const row of input.rows) {
    const previous = filters.get(row.groupId)
    filters.set(row.groupId, {
      id: row.groupId,
      kind: row.projectless ? "projectless" : "project",
      projectName: row.projectless ? "" : previous?.projectName ?? row.projectName,
      missing: (previous?.missing ?? true) && row.restoreTarget.kind === "project_missing",
      count: (previous?.count ?? 0) + 1,
    })
  }
  const filterOptions = [...filters.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "projectless" ? 1 : -1
    const byName = left.projectName.localeCompare(right.projectName, undefined, { sensitivity: "base" })
    return byName !== 0 ? byName : left.id.localeCompare(right.id)
  })

  return {
    groups,
    filterOptions,
    totalCount: input.rows.length,
    hiddenCount: input.rows.length - visible.length,
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export type CodevalancheAppArchiveUnarchivePlan = {
  /** Rows that will be unarchived, in the order they were selected. */
  readonly restore: readonly {
    readonly key: string
    readonly workspaceId: string
    readonly conversationId: string
    readonly title: string
    /** The exact project it goes back to. Never a different one. */
    readonly targetWorkspaceId: string
    readonly moved: boolean
  }[]
  /**
   * Selected rows that cannot go back, with the reason. They stay archived and
   * every byte stays on disk; nothing about them is deleted or relocated.
   */
  readonly refused: readonly {
    readonly key: string
    readonly title: string
    readonly recordedWorkspaceName: string
    readonly recordedRootDir: string
  }[]
}

export function buildCodevalancheAppArchiveUnarchivePlan(input: {
  readonly rows: readonly CodevalancheAppArchiveRow[]
  readonly selectedKeys: readonly string[]
}): CodevalancheAppArchiveUnarchivePlan {
  const byKey = new Map(input.rows.map((row) => [row.key, row]))
  const restore: CodevalancheAppArchiveUnarchivePlan["restore"][number][] = []
  const refused: CodevalancheAppArchiveUnarchivePlan["refused"][number][] = []
  for (const key of input.selectedKeys) {
    const row = byKey.get(key)
    if (!row) continue
    const target = row.restoreTarget
    if (target.kind === "project_missing") {
      refused.push({
        key: row.key,
        title: row.title,
        recordedWorkspaceName: target.recordedWorkspaceName,
        recordedRootDir: target.recordedRootDir,
      })
      continue
    }
    restore.push({
      key: row.key,
      // The PATCH goes to the workspace the row is listed under, because that is
      // where the ledger entry lives; the resolved target is what proves that
      // workspace is still the origin. They are the same project by
      // construction, and a mismatch is what `project_missing` catches.
      workspaceId: row.workspaceId,
      conversationId: row.conversationId,
      title: row.title,
      targetWorkspaceId: target.workspaceId,
      moved: target.kind === "moved",
    })
  }
  return { restore, refused }
}

export function toggleCodevalancheAppArchiveSelection(
  selected: readonly string[],
  key: string,
): readonly string[] {
  return selected.includes(key)
    ? selected.filter((candidate) => candidate !== key)
    : [...selected, key]
}

/**
 * Drop selections the current filter or search has hidden.
 *
 * Without this, typing in the search box and pressing "Unarchive selected"
 * would act on rows that are no longer on screen — the classic way a bulk
 * action does something nobody watched it do.
 */
export function pruneCodevalancheAppArchiveSelection(
  selected: readonly string[],
  view: CodevalancheAppArchiveView,
): readonly string[] {
  const visible = new Set(view.groups.flatMap((group) => group.rows.map((row) => row.key)))
  return selected.filter((key) => visible.has(key))
}
