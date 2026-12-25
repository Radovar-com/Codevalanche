import assert from "node:assert/strict"
import test from "node:test"
import { mergeProjectSettingsFolders, projectSettingsFolderRefusal } from "../../app/studio/_components/project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { projectFoldersToReconcile } from "../../app/studio/_components/project-settings/codevalancheStudioProjectSettingsMigration.ts"
import { dedupeFoldersAgainstProjects } from "../../app/studio/_components/codevalancheStudioProjectPickerModel.ts"

// The engine gives a run both folders (`agents_owners_folders.rs` path_key, missions `same_folder`):
// letter case is one folder on Windows and two on Linux.
test("on Linux two folders that differ by letter case are both shown, offered and kept", () => {
  assert.deepEqual(mergeProjectSettingsFolders({ principal: "/home/ana/app", project: ["/home/ana/date"], mission: ["/home/ana/Date", "/home/ana/App"] }).added,
    ["/home/ana/date", "/home/ana/Date", "/home/ana/App"])
  assert.equal(projectSettingsFolderRefusal("/home/ana/Date", { principal: "/home/ana/app", added: ["/home/ana/date"] }), null)
  assert.deepEqual(projectFoldersToReconcile(["/home/ana/date"], ["/home/ana/Date"]), { addToProject: ["/home/ana/Date"], addToMission: ["/home/ana/date"] })
  const folder = { kind: "folder", name: "App", path: "/home/ana/App", isGitRepository: true } as const
  const project = { kind: "project", id: "w", name: "app", path: "/home/ana/app", isGitRepository: true } as const
  assert.deepEqual(dedupeFoldersAgainstProjects({ folders: [folder], projects: [project] }), [folder])
})

test("control: the same folder is shown once, on Windows whatever its letter case and separators", () => {
  assert.deepEqual(mergeProjectSettingsFolders({ principal: "C:\\Work\\App", project: ["c:/work/app/", "C:\\Ședințe"], mission: ["c:\\ședințe\\"] }).added, ["C:\\Ședințe"])
  assert.equal(projectSettingsFolderRefusal("\\\\Server\\Share\\", { principal: null, added: ["\\\\server\\share"] }), "already")
  assert.equal(projectSettingsFolderRefusal("/home/ana/date/", { principal: null, added: ["/home/ana/date"] }), "already")
  const folder = { kind: "folder", name: "App", path: "C:\\Work\\App", isGitRepository: true } as const
  const project = { kind: "project", id: "w", name: "App", path: "c:\\work\\app\\", isGitRepository: true } as const
  assert.deepEqual(dedupeFoldersAgainstProjects({ folders: [folder], projects: [project] }), [])
})
