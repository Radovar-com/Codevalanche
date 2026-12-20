import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildWorkspaceConversationArchiveRecord,
  isCodevalancheArchiveRestoreTargetRestorable,
  normalizeWorkspaceConversationArchiveRecord,
  resolveCodevalancheArchiveRestoreTarget,
} from "../../lib/codevalanche/workspace/workspaceConversationArchiveRecord.ts"
import {
  CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID,
  buildCodevalancheAppArchiveRows,
  buildCodevalancheAppArchiveUnarchivePlan,
  buildCodevalancheAppArchiveView,
  pruneCodevalancheAppArchiveSelection,
  toggleCodevalancheAppArchiveSelection,
  type CodevalancheAppArchiveSource,
} from "../../app/studio/settings/_components/codevalancheAppArchiveGroupingModel.ts"

const PROJECTS = [
  { id: "ws-a", name: "Alpha", rootDir: "C:/projects/alpha" },
  { id: "ws-b", name: "Beta", rootDir: "C:/projects/beta" },
]

function record(overrides: Record<string, unknown> = {}) {
  return buildWorkspaceConversationArchiveRecord({
    archivedAt: "2026-08-20T10:00:00.000Z",
    reason: "auto_inactive",
    inactiveDays: 7,
    originWorkspaceId: "ws-a",
    originWorkspaceName: "Alpha",
    originWorkspaceRootDir: "C:/projects/alpha",
    originProjectless: false,
    ...overrides,
  } as never)
}

function source(overrides: Partial<CodevalancheAppArchiveSource> = {}): CodevalancheAppArchiveSource {
  return {
    workspaceId: "ws-a",
    workspaceName: "Alpha",
    workspaceRootDir: "C:/projects/alpha",
    conversationId: "conv-1",
    title: "Refactor the parser",
    archiveRecord: record(),
    updatedAt: "2026-08-20T10:00:00.000Z",
    ...overrides,
  }
}

function rowsFrom(sources: readonly CodevalancheAppArchiveSource[], projectless: readonly string[] = []) {
  return buildCodevalancheAppArchiveRows({
    sources,
    projects: PROJECTS,
    projectlessWorkspaceIds: projectless,
  })
}

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

test("an archive record without a timestamp or an origin is not a partial record, it is none", () => {
  assert.equal(normalizeWorkspaceConversationArchiveRecord(null), null)
  assert.equal(normalizeWorkspaceConversationArchiveRecord({ reason: "manual" }), null)
  assert.equal(
    normalizeWorkspaceConversationArchiveRecord({ archivedAt: "2026-08-20T10:00:00.000Z" }),
    null,
    "no origin means nothing can be said about where it came from",
  )
  // An unrecognized reason is read as manual rather than refused: the row still
  // exists, and "archived by you" is the claim that cannot invent a threshold.
  assert.equal(
    normalizeWorkspaceConversationArchiveRecord({
      archivedAt: "2026-08-20T10:00:00.000Z",
      originWorkspaceId: "ws-a",
      reason: "whatever",
    })?.reason,
    "manual",
  )
  // inactiveDays only survives on an auto row, so a manual record can never
  // render "archived after 7 inactive days".
  assert.equal(
    normalizeWorkspaceConversationArchiveRecord({
      archivedAt: "2026-08-20T10:00:00.000Z",
      originWorkspaceId: "ws-a",
      reason: "manual",
      inactiveDays: 7,
    })?.inactiveDays,
    null,
  )
})

// ---------------------------------------------------------------------------
// Restoring: exactly where it came from, or nowhere
// ---------------------------------------------------------------------------

test("unarchive restores the exact recorded project", () => {
  const target = resolveCodevalancheArchiveRestoreTarget({
    currentWorkspaceId: "ws-a",
    record: record(),
    projects: PROJECTS,
  })
  assert.deepEqual(target, { kind: "ready", workspaceId: "ws-a" })
  assert.equal(isCodevalancheArchiveRestoreTargetRestorable(target), true)
})

test("a project that MOVED is still the same project, and the move is named", () => {
  const target = resolveCodevalancheArchiveRestoreTarget({
    currentWorkspaceId: "ws-a",
    record: record({ originWorkspaceRootDir: "D:/old/alpha" }),
    projects: PROJECTS,
  })
  assert.deepEqual(target, {
    kind: "moved",
    workspaceId: "ws-a",
    recordedRootDir: "D:/old/alpha",
    currentRootDir: "C:/projects/alpha",
  })
  assert.equal(isCodevalancheArchiveRestoreTargetRestorable(target), true)
})

test("a MISSING project refuses the restore instead of choosing another one", () => {
  const target = resolveCodevalancheArchiveRestoreTarget({
    currentWorkspaceId: "ws-gone",
    record: record({ originWorkspaceId: "ws-gone", originWorkspaceName: "Gamma", originWorkspaceRootDir: "C:/projects/gamma" }),
    // Note "Gamma" is absent while two other projects exist: a name- or
    // path-based fallback would have somewhere plausible to put this row, and
    // must not use it.
    projects: PROJECTS,
  })
  assert.deepEqual(target, {
    kind: "project_missing",
    recordedWorkspaceId: "ws-gone",
    recordedWorkspaceName: "Gamma",
    recordedRootDir: "C:/projects/gamma",
  })
  assert.equal(isCodevalancheArchiveRestoreTargetRestorable(target), false)
})

test("a row archived before provenance existed restores to the workspace it is listed in", () => {
  assert.deepEqual(
    resolveCodevalancheArchiveRestoreTarget({
      currentWorkspaceId: "ws-b",
      record: null,
      projects: PROJECTS,
    }),
    { kind: "unrecorded_origin", workspaceId: "ws-b" },
  )
})

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

test("rows group by ORIGIN project with counts, and projectless tasks are their own group", () => {
  const view = buildCodevalancheAppArchiveView({
    rows: rowsFrom([
      source({ conversationId: "a1" }),
      source({ conversationId: "a2" }),
      source({
        conversationId: "b1",
        workspaceId: "ws-b",
        workspaceName: "Beta",
        workspaceRootDir: "C:/projects/beta",
        archiveRecord: record({ originWorkspaceId: "ws-b", originWorkspaceName: "Beta", originWorkspaceRootDir: "C:/projects/beta" }),
      }),
      source({
        conversationId: "t1",
        workspaceId: "ws-task",
        workspaceName: "Task: notes (abc123)",
        archiveRecord: record({ originWorkspaceId: "ws-task", originProjectless: true }),
      }),
    ]),
    projectFilter: "all",
    query: "",
    sortKey: "newest",
  })

  assert.deepEqual(
    view.groups.map((group) => [group.id, group.count, group.kind]),
    [
      ["ws-a", 2, "project"],
      ["ws-b", 1, "project"],
      // The task group is always last so it does not move as projects are
      // added and renamed.
      [CODEVALANCHE_APP_ARCHIVE_PROJECTLESS_GROUP_ID, 1, "projectless"],
    ],
  )
  assert.equal(view.totalCount, 4)
  assert.equal(view.hiddenCount, 0)
})

test("a group whose origin project is gone is flagged missing, and still shows its rows", () => {
  const view = buildCodevalancheAppArchiveView({
    rows: rowsFrom([
      source({
        conversationId: "g1",
        workspaceId: "ws-gone",
        workspaceName: "Gamma",
        archiveRecord: record({ originWorkspaceId: "ws-gone", originWorkspaceName: "Gamma", originWorkspaceRootDir: "C:/projects/gamma" }),
      }),
    ]),
    projectFilter: "all",
    query: "",
    sortKey: "newest",
  })
  assert.equal(view.groups.length, 1)
  assert.equal(view.groups[0]!.missing, true)
  assert.equal(view.groups[0]!.rows[0]!.restorable, false)
  assert.equal(view.groups[0]!.projectName, "Gamma", "the recorded name is what is left to show")
})

test("the project name follows a live rename, and falls back to the snapshot once it is gone", () => {
  const renamed = rowsFrom([source()], [])
  assert.equal(renamed[0]!.projectName, "Alpha")

  const gone = buildCodevalancheAppArchiveRows({
    sources: [source({
      archiveRecord: record({ originWorkspaceName: "Alpha (as archived)" }),
    })],
    projects: [],
    projectlessWorkspaceIds: [],
  })
  assert.equal(gone[0]!.projectName, "Alpha (as archived)")
})

test("live name and path are display data while recorded identity and root classify restore", () => {
  const rows = buildCodevalancheAppArchiveRows({
    sources: [source({
      workspaceName: "Catalog snapshot name",
      workspaceRootDir: "Z:/catalog-snapshot",
      archiveRecord: record({
        originWorkspaceId: "ws-a",
        originWorkspaceName: "Alpha when archived",
        originWorkspaceRootDir: "D:/recorded-alpha",
      }),
    })],
    projects: [{ id: "ws-a", name: "Alpha Renamed", rootDir: "C:/current-alpha" }],
    projectlessWorkspaceIds: [],
  })
  assert.equal(rows[0]!.projectName, "Alpha Renamed")
  assert.equal(rows[0]!.projectRootDir, "C:/current-alpha")
  assert.deepEqual(rows[0]!.restoreTarget, {
    kind: "moved",
    workspaceId: "ws-a",
    recordedRootDir: "D:/recorded-alpha",
    currentRootDir: "C:/current-alpha",
  })
})

// ---------------------------------------------------------------------------
// Filter, search, sort
// ---------------------------------------------------------------------------

test("the project filter narrows to one group and reports what it hid", () => {
  const rows = rowsFrom([
    source({ conversationId: "a1" }),
    source({
      conversationId: "b1",
      workspaceId: "ws-b",
      archiveRecord: record({ originWorkspaceId: "ws-b", originWorkspaceName: "Beta" }),
    }),
  ])
  const all = buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "", sortKey: "newest" })
  assert.equal(all.groups.length, 2)
  assert.equal(all.hiddenCount, 0)

  const one = buildCodevalancheAppArchiveView({ rows, projectFilter: "ws-b", query: "", sortKey: "newest" })
  assert.deepEqual(one.groups.map((group) => group.id), ["ws-b"])
  assert.equal(one.hiddenCount, 1)
  // The filter menu still offers every project, or narrowing would be one-way.
  assert.deepEqual(one.filterOptions.map((option) => option.id), ["ws-a", "ws-b"])
})

test("search matches the conversation title and the project name", () => {
  const rows = rowsFrom([
    source({ conversationId: "a1", title: "Refactor the parser" }),
    source({
      conversationId: "b1",
      workspaceId: "ws-b",
      title: "Unrelated",
      archiveRecord: record({ originWorkspaceId: "ws-b", originWorkspaceName: "Beta" }),
    }),
  ])

  const byTitle = buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "parser", sortKey: "newest" })
  assert.deepEqual(byTitle.groups.flatMap((group) => group.rows.map((row) => row.conversationId)), ["a1"])

  const byProject = buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "beta", sortKey: "newest" })
  assert.deepEqual(byProject.groups.flatMap((group) => group.rows.map((row) => row.conversationId)), ["b1"])

  // A path fragment matching half the archive would look like a broken search.
  const byPath = buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "C:/projects", sortKey: "newest" })
  assert.equal(byPath.groups.length, 0)
  assert.equal(byPath.hiddenCount, 2)
})

test("sorting by newest, oldest and title reorders within each group", () => {
  const rows = rowsFrom([
    source({ conversationId: "a1", title: "Zebra", archiveRecord: record({ archivedAt: "2026-08-01T00:00:00.000Z" }) }),
    source({ conversationId: "a2", title: "apple", archiveRecord: record({ archivedAt: "2026-08-25T00:00:00.000Z" }) }),
  ])
  const ids = (sortKey: "newest" | "oldest" | "title") =>
    buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "", sortKey })
      .groups[0]!.rows.map((row) => row.conversationId)

  assert.deepEqual(ids("newest"), ["a2", "a1"])
  assert.deepEqual(ids("oldest"), ["a1", "a2"])
  // Case-insensitive: an ASCII sort would put "Zebra" before "apple".
  assert.deepEqual(ids("title"), ["a2", "a1"])
})

test("a row with no archive time is sorted by its last change rather than dropped to the end", () => {
  const rows = rowsFrom([
    source({ conversationId: "old", archiveRecord: record({ archivedAt: "2026-08-01T00:00:00.000Z" }) }),
    source({ conversationId: "legacy", archiveRecord: null, updatedAt: "2026-08-27T00:00:00.000Z" }),
  ])
  const view = buildCodevalancheAppArchiveView({ rows, projectFilter: "all", query: "", sortKey: "newest" })
  assert.deepEqual(view.groups[0]!.rows.map((row) => row.conversationId), ["legacy", "old"])
  assert.equal(view.groups[0]!.rows[0]!.archivedAt, null)
  assert.deepEqual(view.groups[0]!.rows[0]!.reason, { key: "archive.reason.unrecorded", values: {} })
})

// ---------------------------------------------------------------------------
// Selection: one action, and it is Unarchive
// ---------------------------------------------------------------------------

test("Unarchive selected restores what it can and refuses the rows whose project is gone", () => {
  const rows = rowsFrom([
    source({ conversationId: "a1" }),
    source({
      conversationId: "g1",
      workspaceId: "ws-gone",
      archiveRecord: record({ originWorkspaceId: "ws-gone", originWorkspaceName: "Gamma", originWorkspaceRootDir: "C:/projects/gamma" }),
    }),
  ])
  const plan = buildCodevalancheAppArchiveUnarchivePlan({
    rows,
    selectedKeys: ["ws-a:a1", "ws-gone:g1"],
  })
  assert.deepEqual(plan.restore, [{
    key: "ws-a:a1",
    workspaceId: "ws-a",
    conversationId: "a1",
    title: "Refactor the parser",
    targetWorkspaceId: "ws-a",
    moved: false,
  }])
  assert.deepEqual(plan.refused, [{
    key: "ws-gone:g1",
    title: "Refactor the parser",
    recordedWorkspaceName: "Gamma",
    recordedRootDir: "C:/projects/gamma",
  }])
})

test("selection toggles, and rows hidden by the filter are dropped before the action runs", () => {
  const rows = rowsFrom([
    source({ conversationId: "a1" }),
    source({
      conversationId: "b1",
      workspaceId: "ws-b",
      archiveRecord: record({ originWorkspaceId: "ws-b", originWorkspaceName: "Beta" }),
    }),
  ])
  let selected = toggleCodevalancheAppArchiveSelection([], "ws-a:a1")
  selected = toggleCodevalancheAppArchiveSelection(selected, "ws-b:b1")
  assert.deepEqual(selected, ["ws-a:a1", "ws-b:b1"])
  selected = toggleCodevalancheAppArchiveSelection(selected, "ws-a:a1")
  assert.deepEqual(selected, ["ws-b:b1"])

  const narrowed = buildCodevalancheAppArchiveView({ rows, projectFilter: "ws-a", query: "", sortKey: "newest" })
  assert.deepEqual(
    pruneCodevalancheAppArchiveSelection(["ws-a:a1", "ws-b:b1"], narrowed),
    ["ws-a:a1"],
    "a bulk action must never touch a row that is no longer on screen",
  )
})

test("the App Archive deletes through the authorized archive boundary without project folder deletion", () => {
  const uiSource = readFileSync(path.join(process.cwd(), "app/studio/settings/_components/CodevalancheAppArchiveSection.tsx"), "utf8")
  assert.match(uiSource, /deleteCodevalancheAppArchiveEntries/)
  assert.doesNotMatch(uiSource, /archive\.list\.noDeleteNote|archive\.list\.row\.details|<details/)
  assert.doesNotMatch(uiSource, /deleteFolder|deleteWorkspace|removeDirectory/)
})
