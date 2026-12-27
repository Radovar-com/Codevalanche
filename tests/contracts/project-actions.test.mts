import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import ts from "typescript"
import { readFileSync } from "node:fs"
import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { readCreatedProject, readProjectChatRemoval, readProjectChatRename, readProjectDirectory, readProjectList,
  readProjectRemoval, readProjectRename, readProjectChats } from "../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { renderProjectReads, projectReadsOutput } from "../../scripts/contracts/generate-project-reads.mjs"

const project = { id: "w", name: "West" }
const row = { id: "c", workspaceId: "w", title: "Work" }
const workspace = { ok: true, workspace: project }
const reply = (value: unknown) => Response.json(value)

async function task(first: unknown, second: unknown) {
  const calls: string[] = []
  const { createCodevalancheStudioProjectlessTask } = loadWholeModule("app/studio/_components/codevalancheStudioProjectlessTask.ts")
  const result = await createCodevalancheStudioProjectlessTask({ title: "Work", fetchImpl: async (url: string) => {
    calls.push(url)
    return reply(calls.length === 1 ? first : second)
  } }).catch(() => null)
  return { calls, result }
}

test("project tasks require an owned reservation before the second request", async () => {
  for (const value of [{ id: 7 }, { id: "   " }, { id: "w", reservedRole: "tasks_home" }, { id: "w", reservedRole: null }]) {
    const { result, calls } = await task({ ok: true, workspace: value }, { ok: true, conversation: row })
    assert.equal(calls.length, 1)
    assert.equal(result, null)
  }
  const created = await task(workspace, { ok: true, conversation: row })
  assert.equal(created.result?.conversation.id, row.id)
  assert.deepEqual(created.calls, ["/api/codevalanche/workspaces", "/api/codevalanche/workspaces/w/conversations"])
})

test("project tasks reject a reply for another project or task", async () => {
  for (const value of [{ projectlessTaskBinding: null }, { workspaceId: "wrong" }, { id: false }, { title: [] }, {
    projectlessTaskBinding: { workspaceId: "w", conversationId: "other", managed: true },
  }]) {
    const { result, calls } = await task(workspace, { ok: true, conversation: { ...row, ...value } })
    assert.equal(calls.length, 2)
    assert.equal(result, null)
  }
})

async function sidebar(body: unknown, method: string) {
  const sent: string[] = [], events: string[] = []
  const mark = (value: string) => () => { events.push(value) }
  const { createCodevalancheStudioSidebarProjectActions } = loadWholeModule("app/studio/_components/codevalancheStudioSidebarProjectActions.ts", {
    "next/navigation": {},
    "./codevalancheStudioProjectTabsStore.ts": {
      announceCodevalancheStudioWorkspaceRemoved: mark("removed"), readCodevalancheStudioNewBarEnabled: () => true,
    },
    "./codevalancheStudioFileExternalActions": {},
    "./codevalancheStudioProjectPins.ts": {},
    "./codevalancheStudioConversationData": { mutateConversation: async (input: { conversationId: string }) => { sent.push(input.conversationId) } },
    "../../../lib/client-runtime/codevalancheRouteRequest.ts": { requestCodevalancheRoute: async () => reply(body) },
  })
  const actions = createCodevalancheStudioSidebarProjectActions({
    router: { refresh: mark("refresh") }, projectPendingRemoval: project, projectPendingRename: project,
    projectPendingArchive: project, projectRenameValue: "North", orderedWorkspaces: [project],
    setProjectActionError: (message: string | null) => { if (message) events.push("error") },
    setProjectPendingRemoval: mark("close"), setProjectPendingRename: mark("close"), setProjectPendingArchive: mark("close"),
    setIsRemovingProject: () => {}, setIsRenamingProject: () => {}, setIsArchivingProjectChats: () => {},
  })
  await actions[method](method === "handleMarkProjectChatsRead" ? project.id : undefined)
  return { sent, events }
}

test("project sidebar refuses another project rename and deletion receipts", async () => {
  for (const [outer, inner] of [["North", "North"], ["West", "West"], ["North", "West"], ["West", "North"], ["North", undefined]] as const) {
    const body = { ok: true, workspace: { id: "w", name: outer }, result: { workspace: { id: "w", name: inner } } }
    const outcome = await sidebar(body, "handleRenameProject")
    assert.deepEqual(outcome.events, outer === "North" && inner === "North" ? ["close", "refresh"] : ["error"])
  }
  for (const [method, wrong, valid] of [
    ["handleRenameProject", { ok: true, workspace: { id: "other" } }, { ok: true, workspace: { id: "w", name: "North" } }],
    ["handleRemoveProject", { ok: true, result: { ok: true, workspaceId: "other", pending: true } },
      { ok: true, result: { ok: true, workspaceId: "w", pending: true } }],
  ] as const) {
    for (const body of [wrong, {}, { ok: "true" }, { ok: true, error: "bad" }]) {
      assert.deepEqual((await sidebar(body, method)).events, ["error"])
    }
    assert.ok((await sidebar(valid, method)).events.includes("refresh"))
  }
})

test("project sidebar read and archive preserve only unambiguous in-scope chats", async () => {
  const good = { ...row, readAt: null, lastActivityId: "r", lastActivityOrder: null }
  const conversations = [good, { ...good, id: "x", workspaceId: "other" }, { ...good, id: "dup" }, { ...good, id: "dup" }, null]
  for (const method of ["handleArchiveProjectChats", "handleMarkProjectChatsRead"]) {
    const { sent, events } = await sidebar({ ok: true, conversations }, method)
    assert.deepEqual(sent, ["c"])
    assert.ok(events.includes("error"))
    assert.ok(!events.includes("close"))
    assert.deepEqual((await sidebar({ ok: false, conversations: [good] }, method)).sent, [])
  }
})

test("project fork navigation ignores a foreign conversation and a repeated source", async () => {
  const paths: string[] = []
  let conversation = { ...row }
  const { forkConversationWithFeedback } = loadWholeModule("app/studio/_components/codevalancheConversationMenuMutations.ts", {
    "@/app/studio/_components/codevalancheStudioFileExternalActions": {},
    "@/app/studio/_components/codevalancheStudioConversationData": { buildStudioConversationHref: (_: string, id: string) => id },
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: async () => reply({ ok: true, conversation }) },
  })
  for (conversation of [row, { ...row, id: "wrong", workspaceId: "other" }, { ...row, id: "new" }]) {
    await forkConversationWithFeedback({ workspaceId: "w", conversation: row,
      setIsMutating: () => {}, setActionError: () => {}, router: { push: (path: string) => paths.push(path) } })
  }
  assert.deepEqual(paths, ["new"])
})

test("project receipts fail closed on invalid HTTP and JSON without losing older acknowledgements", async () => {
  const readers = [(response: Response) => readProjectRename(response, "w", "North"), (response: Response) => readProjectRemoval(response, "w"),
    (response: Response) => readProjectChatRename(response, "w", "c", "Work"), readProjectChatRemoval]
  for (const read of readers) {
    for (const response of [new Response("{"), Response.json({ ok: true }, { status: 409 }), reply({ ok: true, errorCode: "denied" }), reply({ ok: true, otherReply: "x" }), reply({})]) {
      assert.equal((await read(response)).ok, false)
    }
    assert.equal((await read(reply({ ok: true }))).ok, true)
  }
  for (const name of ["North", "🚀".repeat(120)]) {
    const body = { ok: true, workspace: { id: "w", name } }
    assert.ok((await readProjectRename(reply(body), "w", " \uFEFF" + name + " ")).ok)
    assert.equal((await readProjectRename(reply(body), "w", name + "x")).ok, false)
  }
  for (const title of ["North", "🚀".repeat(60), "x".repeat(119) + "🚀"]) {
    const body = { ok: true, conversation: { ...row, title: title.slice(0, 120) } }
    assert.ok((await readProjectChatRename(reply(body), "w", "c", "\uFEFF" + title + " ")).ok)
    assert.equal((await readProjectChatRename(reply(body), "w", "c", "old")).ok, false)
  }
  const erased = { messageStores: 1, attachments: 2, row: true, draft: false, localSessions: 1, leftForLater: 0 }
  assert.equal((await readProjectChatRemoval(reply({ ok: true, erased }))).ok, true)
  for (const key of Object.keys(erased)) assert.equal((await readProjectChatRemoval(reply({ ok: true, erased: { ...erased, [key]: -1 } }))).ok, false)
  assert.equal((await readProjectChatRename(reply({ ok: true, conversation: row }), "w", "other", "Work")).ok, false)
  assert.equal((await readProjectChatRename(reply({ ok: true, conversation: row }), "w", "c", "Work")).ok, true)
})

test("project restoration keeps refusal details and distinguishes invalid directories from empty ones", async () => {
  const fault = { ok: false, code: "folder_replaced", error: "moved", folder: "path", confirmFolder: "confirmation" }
  assert.deepEqual(await readCreatedProject(Response.json(fault, { status: 409 }), { restore: "w" }), fault)
  assert.equal((await readCreatedProject(reply(workspace), { restore: "other" })).ok, false)
  assert.equal((await readCreatedProject(reply({ workspace: project }))).ok, true)
  assert.equal(readProjectDirectory({ ok: false, workspaces: [] }), null)
  assert.equal(await readProjectList(Response.json({ ok: true, workspaces: [] }, { status: 503 })), null)
  assert.deepEqual(readProjectDirectory({ workspaces: [null, { id: 1 }] }), { workspaces: [], incomplete: true })
  assert.deepEqual(readProjectDirectory({ workspaces: [] }), { workspaces: [], incomplete: false })
  const tasks = { id: "t", reservedRole: "tasks_home", gitManagement: "codevalanche" }
  assert.deepEqual(readProjectDirectory({ workspaces: [tasks, null, project] }), { workspaces: [tasks, project], incomplete: true })
})

test("project read activity limits count code points and keep explicit null order", async () => {
  const valid = { id: "a", lastActivityId: "🟠".repeat(96), lastActivityOrder: "🟠".repeat(160), readAt: null }
  const answer = await readProjectChats(reply({ conversations: [valid, { ...valid, id: "b", lastActivityOrder: null },
    { ...valid, id: "c", lastActivityId: valid.lastActivityId + "a" }, { ...valid, id: "d", lastActivityOrder: valid.lastActivityOrder + "a" }] }), "w", "read")
  assert.ok(answer.ok)
  assert.equal(answer.skipped, 2)
  assert.deepEqual(answer.conversations.map(item => item.id), ["a", "b"])
})

test("project actions track Rust receipt fields vocabulary and limits", () => {
  const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const snapshot = read(projectReadsOutput)
  assert.equal(renderProjectReads(read), snapshot)
  for (const fragment of ['WORKSPACE_NAME_SCALARS: usize = 120', 'r.title = title.slice(0, 120)']) {
    assert.notEqual(renderProjectReads(file => read(file).replace(fragment, fragment.replace('120', '119'))), snapshot)
  }
  for (const field of ['m["name"] = json!(name)', 's.chars().count() > WORKSPACE_NAME_SCALARS', 'let title = title.trim();', 'registry_wire::removal_finished(id,', 'registry_wire::removal_requested(id)', 'registry_wire::created_project(found', 'registry_wire::created_project(create(ctx, &body)',
    '"folder_replaced"', '"confirmFolder":shown', 'body["code"] = json!(error.code)', '"error":error.message',
    'import_reply::created(workspace)', 'workspaces: workspaces.into_iter()', 'RouteId::Fork, "POST"', 'wire::created(&row)', 'wire::forked(&row)', 'wire::updated(&row',
    ' => "conversation"', ' => "erased"', 'wire::erased(&erased)', '"managed":true', 'serialize_entry("title"', 'value.code_points() > max']) {
    assert.throws(() => renderProjectReads((file: string) => read(file).replaceAll(field, "changed")), /Project read contract/u, field)
  }
  for (const field of ["message_stores", "attachments", "row", "draft", "local_sessions", "left_for_later"]) {
    assert.notEqual(renderProjectReads((file: string) => file.endsWith("/archive/erase.rs")
      ? read(file).replace("pub " + field + ":", "pub changed:") : read(file)), snapshot, field)
  }
  for (const key of ["lastActivityId", "lastActivityOrder"]) {
    assert.notEqual(renderProjectReads((file: string) => read(file).replace('("' + key + '", ', '("' + key + '", 1')), snapshot, key)
  }
})

test("project action consumers await their generated readers without parsing raw bodies", () => {
  const calls: Record<string, string[]> = {
    "CodevalancheConversationOptionsMenu.tsx": ["readProjectChatRemoval"],
    "CodevalancheStudioConversationSidebar.tsx": ["readProjectChatRemoval"],
    "CodevalancheStudioMissingFolder.tsx": ["readCreatedProject"],
    "CodevalancheStudioProjectSettingsBody.tsx": ["readProjectRename"],
    "CodevalancheStudioShell.tsx": ["readCreatedProject"],
    "codevalancheConversationMenuMutations.ts": ["readForkedProjectChat"],
    "codevalancheStudioProjectlessTask.ts": ["readCreatedProject", "readProjectTask"],
    "codevalancheStudioShellActions.ts": ["readCreatedProject", "readCreatedProject", "readProjectChatRename"],
    "codevalancheStudioSidebarProjectActions.ts": ["readProjectRename", "readProjectChats", "readProjectChats", "readProjectRemoval"],
    "codevalancheStudioTasksHome.ts": ["readCreatedProject"],
    "onboarding/useCodevalancheOnboardingStudioContext.ts": ["readProjectList"],
    "project-settings/ProjectSettingsGeneralTab.tsx": ["readProjectRename"],
    "useCodevalancheComposerProjectContext.ts": ["readCreatedProject"],
  }
  for (const [file, expected] of Object.entries(calls)) {
    const source = readFileSync(new URL("../../app/studio/_components/" + file, import.meta.url), "utf8")
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const readers: string[] = [], actual: string[] = []
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && node.moduleSpecifier.text.endsWith("/generated/contracts/workspace-routes/project-reads.ts")) {
        const names = node.importClause?.namedBindings
        if (names && ts.isNamedImports(names)) readers.push(...names.elements.map(item => item.name.text))
      }
      if (ts.isCallExpression(node)) {
        const fn = node.expression
        if (ts.isIdentifier(fn) && ["readProjectRename", "readProjectChatRename"].includes(fn.text)) {
          const sent = fn.text === "readProjectChatRename" ? "nextTitle" : file.includes("Sidebar") ? "nextName" : "trimmed"
          assert.equal(node.arguments.at(-1)?.getText(tree), sent, file)
        }
        if (ts.isPropertyAccessExpression(fn)) assert.notEqual(fn.name.text, "json", file)
        if (ts.isIdentifier(fn) && readers.includes(fn.text) && ts.isAwaitExpression(node.parent)) actual.push(fn.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    assert.deepEqual(actual, expected, file)
  }
})
