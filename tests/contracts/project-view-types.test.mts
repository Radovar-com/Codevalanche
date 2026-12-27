import { stripTypeScriptTypes } from "node:module"
import { runInNewContext } from "node:vm"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import type { ProjectsMemoryFile } from "../../lib/codevalanche/workspace/workspaceProjectsMemoryTypes.ts"
import type { ProjectViewMap } from "../../lib/generated/contracts/workspace-routes/project-views.ts"
import type { fetchCodevalancheStudioProjectsView as request } from "../../app/studio/_components/codevalancheStudioProjectsSettingsModel.ts"
import type { useCodevalancheStudioProjectsView as useView } from "../../app/studio/_components/useCodevalancheStudioProjectsView.ts"

type Same<T, U> = [T, U] extends [U, T] ? true : false
type True<T extends true> = T
type Keys = "project_commands" | "memory" | "memory_file" | "overview" | "links" | "start" | "turns" | "usage"
type ReadMap = { [K in Keys]: Awaited<ReturnType<typeof request<K>>> }
type HookMap = { [K in Keys]: ReturnType<typeof useView<K>>["data"] }
export type CheckProjectViewTypes = [
  True<Same<keyof ProjectViewMap, Keys>>,
  True<Same<ReadMap, ProjectViewMap>>,
  True<Same<ReadMap["memory_file"], ProjectsMemoryFile | null>>,
  True<Same<HookMap, { [K in Keys]: ProjectViewMap[K] | null }>>,
  True<Same<ReadMap["project_commands"]["commands"][number]["approvedBy"], "owner" | "mode">>,
]

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const ui = (file: string) => read("app/studio/_components/" + file)
test("project views bind every read and hook to its view key", () => {
  const generated = read("lib/generated/contracts/workspace-routes/project-views.ts")
  assert.match(generated, /readProjectView<K extends keyof ProjectViewMap>\([\s\S]*?\): ProjectViewMap\[K\] \| undefined/u)
  const model = ui("codevalancheStudioProjectsSettingsModel.ts")
  assert.match(model, /fetchCodevalancheStudioProjectsView<K extends keyof ProjectViewMap>\([\s\S]*?view: K,[\s\S]*?\): Promise<ProjectViewMap\[K\]>/u)
  const hook = ui("useCodevalancheStudioProjectsView.ts")
  assert.match(hook, /useCodevalancheStudioProjectsView<K extends keyof ProjectViewMap>.*view: K;/u)
  assert.ok(hook.includes("useState<ProjectViewMap[K] | null>(null)"))
  assert.doesNotMatch(hook, /fetchCodevalancheStudioProjectsView</u)
})
test("project consumers do not choose their own response type", () => {
  const callers = ["ProjectCommands.tsx", "runningWorkClosedProjects.ts", ...[
    "CoordinatorAwayLine", "MemoryMove", "ProjectsMemory", "ProjectsAgentLinks", "ProjectsUsage",
    "SendMemory", "StartMemory", "SidebarDecisions", "ThreadUsage",
  ].map(name => "CodevalancheStudio" + name + ".tsx")]
  for (const file of callers) {
    const source = ui(file)
    assert.match(source, /(?:use|fetch)CodevalancheStudioProjectsView\(/u, file)
    assert.doesNotMatch(source, /(?:use|fetch)CodevalancheStudioProjectsView</u, file)
  }
  assert.ok(ui("ProjectCommands.tsx").includes('type View = ProjectViewMap["project_commands"]'))
})
test("a missing file after a save cannot replace a draft or be dereferenced", async () => {
  const file = ui("CodevalancheStudioProjectsMemory.tsx")
  const body = file.split('void mutate({ action: "memory_file", name, content: saved,')[1]!
    .split("async current => {")[1]!.split("\n          })")[0]!
  const writes: unknown[] = []
  const selectedFile = { current: "Note.md" }
  const draft = { current: { dirty: true, revision: 1 } }
  let answer: unknown = null
  const after = runInNewContext(stripTypeScriptTypes("(async current => {" + body + "})"), {
    input: { workspaceId: "w", conversationId: "lead" }, name: "Note.md", revision: 1,
    fetchCodevalancheStudioProjectsView: async () => answer,
    readCodevalancheProjectsResponseError: () => new Error("unavailable"),
    setFile: (value: unknown) => writes.push(value), selectedFile, draft,
    setContent: (value: string) => writes.push(value), setEditing: () => {}, setBackBlocked: () => {},
  })
  await after(() => false)
  assert.deepEqual(writes, [])
  await assert.rejects(after(() => true), /unavailable/u)
  assert.deepEqual(writes, [])
  assert.equal(draft.current.dirty, true)
  answer = { name: "Note.md", content: "saved" }
  await after(() => true)
  assert.deepEqual(writes, [answer, "saved"])
  assert.equal(draft.current.dirty, false)
})
