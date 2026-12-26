import assert from "node:assert/strict"
import test from "node:test"
import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

/**
 * Astra's audit 6, point 1 (23 Dec 2026): "Bring back" said the project was
 * back while the chats archived with it stayed in the archive. The chats'
 * engine is a stand-in with the engine's own rule for the mark
 * (`conversations/archived_with_project_tests.rs` proves the rule there);
 * everything else is the Studio's own code.
 */
const PROJECT = "p"
const PROJECTS_KEY = "codevalanche-studio:archived-projects:v1"
const CHATS_KEY = "codevalanche-studio:archived-project-chats:v1"

type Row = { id: string; archived: boolean; deletedAt: string | null; archivedWithProject?: string; archiveRecord: { archivedAt: string; reason: string } | null }
const live = (id: string): Row => ({ id, archived: false, deletedAt: null, archiveRecord: null })
const put = (row: Row, at: number, reason = "manual") => { row.archived = true; row.archiveRecord = { archivedAt: new Date(at).toISOString(), reason } }

function studio(rows: Row[]) {
  const stored = new Map<string, string>()
  const lab = { stored, rows, refuse: (_id: string, _archived: boolean) => false, refuseKey: "", listFails: false, restored: [] as string[] }
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { if (key === lab.refuseKey) throw new Error("quota"); stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
  }
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { localStorage }) })
  const actions = loadWholeModule("app/studio/_components/project-settings/codevalancheStudioArchiveProject.ts", {
    "../codevalancheStudioProjectTabsStore.ts": { announceCodevalancheStudioWorkspaceArchived: () => {} },
    "../codevalancheStudioProjectsSettingsModel.ts": {},
    "../codevalancheStudioConversationData": {
      fetchWorkspaceConversationList: async (input: { includeArchived?: boolean }) => {
        if (lab.listFails) throw new Error("503")
        return structuredClone(rows.filter(row => input.includeArchived || !row.archived))
      },
      mutateConversation: async ({ conversationId, body }: { conversationId: string; body: { archived: boolean; archivedWithProject?: boolean } }) => {
        if (lab.refuse(conversationId, body.archived)) throw new Error("503")
        const row = rows.find(each => each.id === conversationId)!
        delete row.archivedWithProject
        if (body.archived) {
          put(row, Date.now())
          if (body.archivedWithProject) row.archivedWithProject = row.archiveRecord!.archivedAt
        } else {
          Object.assign(row, { archived: false, archiveRecord: null })
          lab.restored.push(conversationId)
        }
      },
    },
  })
  return Object.assign(lab, {
    archive: () => actions.archiveCodevalancheStudioProject({ workspaceId: PROJECT, coordinatorOn: false }) as Promise<boolean>,
    bringBack: () => actions.unarchiveCodevalancheStudioProject(PROJECT) as Promise<boolean>,
    inArchive: () => rows.filter(row => row.archived).map(row => row.id),
    projectArchived: () => PROJECT in JSON.parse(stored.get(PROJECTS_KEY) ?? "{}"),
  })
}
const many = (count: number) => Array.from({ length: count }, (_, index) => live(`cwc_${"0".repeat(8)}-0000-4000-8000-${String(index).padStart(12, "0")}`))

test("both chats come back when the browser storage refused the list", async () => {
  const lab = studio([live("a"), live("b")])
  lab.refuseKey = CHATS_KEY
  assert.equal(await lab.archive(), true)
  assert.deepEqual(lab.inArchive(), ["a", "b"])
  assert.equal(await lab.bringBack(), true)
  assert.deepEqual(lab.inArchive(), [])
  assert.equal(lab.projectArchived(), false)
})

test("a chat that is refused keeps the project in Archived, and the next try takes only that one", async () => {
  const lab = studio([live("a"), live("b")])
  await lab.archive()
  lab.refuse = (id, archived) => id === "a" && !archived
  assert.equal(await lab.bringBack(), false)
  assert.deepEqual(lab.inArchive(), ["a"])
  assert.equal(lab.projectArchived(), true)
  lab.refuse = () => false
  lab.restored.length = 0
  assert.equal(await lab.bringBack(), true)
  assert.deepEqual(lab.restored, ["a"])
  assert.equal(lab.projectArchived(), false)
})

test("a chat list that cannot be read is not a project without chats", async () => {
  const lab = studio([live("a")])
  await lab.archive()
  lab.listFails = true
  assert.equal(await lab.bringBack(), false)
  assert.equal(lab.projectArchived(), true)
  assert.deepEqual(lab.inArchive(), ["a"])
})

for (const count of [744, 2_001]) test(`${count} chats come back after a restart with nothing but the project's mark`, async () => {
  const lab = studio(many(count))
  await lab.archive()
  lab.stored.delete(CHATS_KEY)
  assert.equal(await lab.bringBack(), true)
  assert.deepEqual(lab.inArchive(), [])
})

test("a chat the person archived, before or after, stays in the archive", async () => {
  const before = live("before"), again = live("again")
  put(before, Date.now() - 60_000)
  const lab = studio([before, again, live("other")])
  await lab.archive()
  // Brought back on its own from the Archive, then archived by hand.
  delete again.archivedWithProject
  put(again, Date.now() + 1_000)
  assert.equal(await lab.bringBack(), true)
  assert.deepEqual(lab.inArchive(), ["before", "again"])
})

test("two projects keep their own chats, and pressing twice asks once", async () => {
  const lab = studio([live("a"), live("b")])
  lab.stored.set(PROJECTS_KEY, JSON.stringify({ q: 1 }))
  lab.stored.set(CHATS_KEY, JSON.stringify({ q: ["x"] }))
  await lab.archive()
  assert.deepEqual(await Promise.all([lab.bringBack(), lab.bringBack()]), [true, true])
  assert.deepEqual(lab.restored.toSorted(), ["a", "b"])
  assert.deepEqual(JSON.parse(lab.stored.get(CHATS_KEY)!), { q: ["x"] })
  assert.deepEqual(JSON.parse(lab.stored.get(PROJECTS_KEY)!), { q: 1 })
  assert.equal(await lab.bringBack(), true, "again, with nothing left to bring back")
})

test("a project an older version archived: its list, or the time when the list was lost or cut", async () => {
  const at = Date.now() - 100_000
  const old = (list: string[] | null) => {
    const rows = [live("before"), live("swept"), live("a"), live("b")]
    put(rows[0]!, at - 5_000); put(rows[1]!, at + 50, "auto_inactive"); put(rows[2]!, at + 10); put(rows[3]!, at + 20)
    const lab = studio(rows)
    lab.stored.set(PROJECTS_KEY, JSON.stringify({ [PROJECT]: at }))
    if (list) lab.stored.set(CHATS_KEY, JSON.stringify({ [PROJECT]: list }))
    return lab
  }
  const listed = old(["a"])
  assert.equal(await listed.bringBack(), true)
  assert.deepEqual(listed.inArchive(), ["before", "swept", "b"], "a whole list is the answer")
  for (const list of [null, Array.from({ length: 2_000 }, (_, index) => index === 0 ? "a" : `gone-${index}`)]) {
    const lab = old(list)
    assert.equal(await lab.bringBack(), true)
    assert.deepEqual(lab.inArchive(), ["before", "swept"])
  }
})
