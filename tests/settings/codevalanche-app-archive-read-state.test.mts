import assert from "node:assert/strict"
import test from "node:test"

import {
  loadCodevalancheAppArchive,
  projectCodevalancheAppArchiveProjectlessWorkspaceIds,
  projectCodevalancheAppArchiveSources,
} from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"
import {
  buildCodevalancheAppArchiveRows,
  buildCodevalancheAppArchiveView,
  buildCodevalancheAppArchiveUnarchivePlan,
  CODEVALANCHE_APP_ARCHIVE_SORT_KEYS,
  pruneCodevalancheAppArchiveSelection,
  toggleCodevalancheAppArchiveSelection,
} from "../../app/studio/settings/_components/codevalancheAppArchiveGroupingModel.ts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../helpers/localizedTexts.mts"
import { deferred, find, HookFixture, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"

function archiveReadFixture(mutations: Record<string, unknown> = {}) {
  const requests: { url: string; cache: RequestCache | undefined }[] = []
  const replies: ReturnType<typeof deferred<Response>>[] = []
  const reads: ReturnType<typeof loadCodevalancheAppArchive>[] = []
  const scopes: string[][] = []
  const locale = {
    presentation: {},
    translator: {
      t: (key: keyof typeof CODEVALANCHE_LOCALE_BUNDLE_EN.messages) => CODEVALANCHE_LOCALE_BUNDLE_EN.messages[key],
    },
  }
  const controls = Object.fromEntries([
    "DropdownMenu", "DropdownMenuTrigger", "DropdownMenuContent", "DropdownMenuItem", "Ellipsis", "FolderOpen",
    "Settings", "ListChecks", "ChevronLeft", "Trash2", "X",
    "SearchField", "Select", "SelectTrigger", "SelectValue", "SelectContent", "SelectItem",
    "AlertDialog", "AlertDialogContent", "AlertDialogHeader", "AlertDialogTitle", "AlertDialogDescription", "AlertDialogFooter",
    "CodevalancheDesktopSettingsArchiveAutomationSection", "CodevalancheDiskCleanupSection",
    "CodevalancheStorageSection", "CodevalancheDiskSpaceSection", "CodevalancheAppRemovedProjectsSection",
  ].map(name => [name, name]))
  const component = "app/studio/settings/_components/CodevalancheAppArchiveSection.tsx"
  const row = new HookFixture().load(component, ["CodevalancheArchiveRow"], {
    Button: "button", Checkbox: "checkbox", ArchiveRestore: "archive-restore",
  }).leaf()
  const fixture = new HookFixture().load(
    component,
    ["CodevalancheAppArchiveSection"], {
      ...controls, CARD_SURFACE_CLASS: "",
      Button: "button", LoadingState: "archive-loading", ErrorState: "archive-error", EmptyState: "archive-empty",
      CodevalancheArchiveRow: row, ChevronRight: "chevron-right",
      SETTINGS_PAGE_CLASS: "", SETTINGS_PAGE_TITLE_CLASS: "", PLATFORM_FOCUS_RING_CLASS: "",
      cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
      formatCodevalancheDateTime: (iso: string) => iso,
      useCodevalancheLocalization: () => locale,
      loadCodevalancheAppArchive: (workspaces: Parameters<typeof loadCodevalancheAppArchive>[0]) => {
        scopes.push(workspaces.map(workspace => workspace.id))
        const read = loadCodevalancheAppArchive(workspaces, (url, init) => {
          requests.push({ url: String(url), cache: init?.cache })
          const reply = deferred<Response>()
          replies.push(reply)
          return reply.promise
        })
        reads.push(read)
        return read
      },
      projectCodevalancheAppArchiveProjectlessWorkspaceIds, projectCodevalancheAppArchiveSources,
      buildCodevalancheAppArchiveRows, buildCodevalancheAppArchiveView, CODEVALANCHE_APP_ARCHIVE_SORT_KEYS,
      pruneCodevalancheAppArchiveSelection, toggleCodevalancheAppArchiveSelection, buildCodevalancheAppArchiveUnarchivePlan,
      ...mutations,
    },
  )
  const input = {
    workspaces: [{ id: "alpha", name: "Alpha", rootDir: "/synthetic/alpha" }],
    archiveSettings: {},
    onArchiveSettingsChange: () => { throw new Error("Reading must not change archive settings") },
  }
  const observe = (type: string) => nodes(fixture.tree).filter(node => node.type === type).length
  const refused = () => Response.json({ ok: false }, { status: 503 })
  async function rejectCatalog(index: number) {
    replies[index].resolve(refused())
    await assert.rejects(reads[index])
    await settle()
    fixture.render()
  }
  return { fixture, input, observe, replies, reads, requests, scopes, rejectCatalog }
}

test("archive refresh retires the previous read error until the current catalog responds", async () => {
  const { fixture, input, observe, replies, reads, requests, scopes, rejectCatalog } = archiveReadFixture()
  try {
    fixture.render(input)
    await rejectCatalog(0)
    const error = find(fixture.tree, node => node.type === "archive-error")
    assert.equal(error.props.message, "Codevalanche could not read the archive.")

    error.props.onRetry()
    fixture.render()
    assert.equal(observe("archive-loading"), 1)
    assert.equal(observe("archive-error"), 0, "the failed catalog must not stay visible during the retry")

    fixture.render({ ...input, workspaces: [{ id: "beta", name: "Beta", rootDir: "/synthetic/beta" }] })
    await rejectCatalog(1)
    assert.equal(observe("archive-loading"), 1)
    assert.equal(observe("archive-error"), 0, "an older response must not fail the current catalog")

    await rejectCatalog(2)
    assert.equal(observe("archive-loading"), 0)
    find(fixture.tree, node => node.type === "archive-error").props.onRetry()
    fixture.render()
    replies[3].resolve(Response.json({ ok: true, entries: [], failedWorkspaceIds: [], nextCursor: null }))
    await reads[3]
    await settle()
    fixture.render()
    assert.equal(observe("archive-loading") + observe("archive-error"), 0)
    assert.equal(observe("archive-empty"), 1)

    assert.deepEqual(scopes, [["alpha"], ["alpha"], ["beta"], ["beta"]])
    assert.deepEqual(requests, Array(4).fill({ url: "/api/codevalanche-desktop/archive/conversations?limit=200&details=1", cache: "no-store" }))
  } finally {
    fixture.unmount()
  }
})

for (const action of ["restore", "delete"] as const) {
  test("archive " + action + " clears the prior catalog alert when the operation starts", async () => {
    const calls: { action: string; args: unknown[] }[] = []
    const pending = deferred<never>()
    const { fixture, input, observe, replies, reads, rejectCatalog } = archiveReadFixture({
      unarchiveCodevalancheAppArchiveEntries: (...args: unknown[]) => {
        calls.push({ action: "restore", args })
        return pending.promise
      },
      deleteCodevalancheAppArchiveEntries: (...args: unknown[]) => {
        calls.push({ action: "delete", args })
        return pending.promise
      },
    })
    const button = (label: string) => find(fixture.tree, node =>
      (node.type === "button" || node.type === "DropdownMenuItem") && (node.props["aria-label"] === label || node.props.children === label || (Array.isArray(node.props.children) && node.props.children.includes(label))))
    try {
      fixture.render(input)
      replies[0].resolve(Response.json({
        ok: true, failedWorkspaceIds: [], nextCursor: null,
        entries: [{
          workspace: { ...input.workspaces[0], removedFromRegistry: false },
          conversation: { id: "archived-chat", workspaceId: "alpha", title: "Archived chat", archived: true, updatedAt: "2026-10-01T00:00:00.000Z" },
        }],
      }))
      await reads[0]
      await settle()
      fixture.render()
      find(fixture.tree, node => node.type === "CodevalancheDesktopSettingsArchiveAutomationSection").props.onArchiveChanged()
      fixture.render()
      await rejectCatalog(1)
      assert.equal(observe("archive-error"), 1)

      const entryPoint = button(action === "restore" ? "Unarchive" : "Delete project archive")
      assert.equal(entryPoint.props.disabled, false)
      if (action === "delete") entryPoint.props.onSelect()
      else entryPoint.props.onClick()
      if (action === "delete") {
        fixture.render()
        const confirmation = find(fixture.tree, node => node.type === "AlertDialog" && node.props.open)
        assert.equal(calls.length, 0)
        find(confirmation, node => node.type === "button" && node.props.children === "Delete").props.onClick()
      }
      fixture.render()

      const refs = [{ workspaceId: "alpha", conversationId: "archived-chat" }]
      assert.deepEqual(calls, [{ action, args: action === "restore" ? [refs] : ["alpha", refs] }])
      assert.equal(observe("archive-error"), 0, "starting the archive operation must dismiss the old catalog alert")
    } finally {
      fixture.unmount()
    }
  })
}

test("a chat whose project was removed after the list was read says the project is missing, not to try again", async () => {
  let error = "archive_project_removed"
  const { fixture, input, replies, reads } = archiveReadFixture({
    unarchiveCodevalancheAppArchiveEntries: async (refs: object[]) => ({ restored: [], failed: refs.map(ref => ({ ...ref, error })) }),
  })
  // The fixture stands in for the browser's window only where the section needs it.
  const page = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true })
  const said = (text: string) => JSON.stringify(fixture.tree, (key, value) => key === "_owner" ? undefined : value).includes(text)
  const unarchive = async () => {
    find(fixture.tree, node => node.type === "button" && (node.props["aria-label"] === "Unarchive" || node.props.children === "Unarchive"
      || (Array.isArray(node.props.children) && node.props.children.includes("Unarchive")))).props.onClick()
    await settle()
    fixture.render()
  }
  try {
    fixture.render(input)
    replies[0].resolve(Response.json({ ok: true, failedWorkspaceIds: [], nextCursor: null, entries: [{
      workspace: { ...input.workspaces[0], removedFromRegistry: false },
      conversation: { id: "chat", workspaceId: "alpha", title: "Chat", archived: true, updatedAt: "2026-10-01T00:00:00.000Z" },
    }] }))
    await reads[0]
    await settle()
    fixture.render()
    await unarchive()
    assert.ok(said("{count} could not be restored because its project is missing."))
    assert.ok(!said("Could not unarchive. Try again."))
    error = "changed"
    await unarchive()
    assert.ok(said("Could not unarchive. Try again."))
    assert.ok(!said("its project is missing"))
  } finally {
    fixture.unmount()
    if (page) Object.defineProperty(globalThis, "window", page)
    else Reflect.deleteProperty(globalThis, "window")
  }
})
