import assert from "node:assert/strict"
import test from "node:test"
import { loadCodevalancheStudioBootstrap } from "../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts"
import {
  isBootstrapProject, readBootstrapProjects, readCreatedProject, readProjectDirectory, readProjectList, readProjectRename,
} from "../../lib/generated/contracts/workspace-routes/project-reads.ts"

// A project saved without a description holds `brief: null`, and the engine sends the manifest as it was stored.
const saved = (id: string, brief: string | null = null) => ({
  id, tenantId: "t", ownerId: "o", name: "Project " + id, slug: id, templateId: "general_code_project", fidelityMode: "standard",
  createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-01-02T03:04:05.000Z", gitInitialized: false, gitManagement: "external",
  latestCommitSha: null, projectContextId: null, rootDir: "/projects/" + id, reservedRole: null, brief, startRequestId: null, lifecycle: "active",
})
const ids = (rows?: readonly { id: string }[]) => rows?.map(row => row.id)

function start(workspaces: ReturnType<typeof saved>[]) {
  return loadCodevalancheStudioBootstrap({
    searchParams: new URLSearchParams(), subject: { tenantId: "t", userId: "u" }, now: () => "2026-01-02T03:04:05.000Z",
    fetcher: async url => {
      const { pathname } = new URL(url, "http://studio.test")
      if (pathname.endsWith("/session-recovery")) return Response.json({ ok: true, configured: false })
      if (pathname.endsWith("/workspaces")) return Response.json({ ok: true, workspaces })
      if (pathname.endsWith("/conversations")) return Response.json({ ok: true, conversations: [{ id: "chat", workspaceId: workspaces[0].id, title: "Chat" }] })
      if (pathname.endsWith("/conversation")) return Response.json({ ok: true, revision: "r1", page: { total: 1, olderRemaining: 0 }, slice: {
        selectedConversationId: "chat", selectedConversationArchived: false, agentLoopHistory: [], startProvenance: null,
        conversationReport: { workspaceId: workspaces[0].id, workspaceName: workspaces[0].name, templateId: "general_code_project", readinessStatus: "ready",
          entries: [{ id: "answer", kind: "agent", body: "Answer", createdAt: "2026-01-02T03:04:05.000Z" }] },
      } })
      const workspace = workspaces.find(row => pathname.endsWith("/workspaces/" + row.id))
      return workspace ? Response.json({ ok: true, workspace, studioModelPreference: null }) : Response.json({ ok: false }, { status: 404 })
    },
  })
}

test("the window starts on its only project when that project has no description", async () => {
  const result = await start([saved("only")])
  assert.equal(result.kind, "ready")
  assert.ok(result.kind === "ready")
  assert.deepEqual(ids(result.props.workspaces), ["only"])
  assert.equal(result.props.missingIdentity, null)
  assert.equal(result.props.selected?.workspace.id, "only")
})

test("projects without a description stay in the list, beside others and on their own", async () => {
  for (const workspaces of [[saved("a"), saved("b", "Text"), saved("c", "")], [saved("a"), saved("b")]]) {
    const body = { ok: true, workspaces }
    assert.deepEqual(ids(readBootstrapProjects(body)?.listed), ids(workspaces))
    assert.deepEqual(ids(readBootstrapProjects({ ok: true, workspaces: [], unavailableWorkspaces: workspaces })?.unavailable), ids(workspaces))
    for (const directory of [readProjectDirectory(body), await readProjectList(Response.json(body))]) {
      assert.deepEqual(ids(directory?.workspaces), ids(workspaces))
      assert.equal(directory?.incomplete, false)
    }
  }
})

test("opening, creating and renaming a project without a description succeed", async () => {
  const workspace = saved("a")
  assert.equal(isBootstrapProject({ ok: true, workspace, studioModelPreference: null }, "a"), true)
  for (const status of [200, 201]) {
    const created = await readCreatedProject(Response.json({ ok: true, workspace }, { status }))
    assert.ok(created.ok)
    assert.equal(created.workspace.id, "a")
  }
  assert.equal((await readProjectRename(Response.json({ ok: true, workspace }), "a", workspace.name)).ok, true)
  assert.equal((await readProjectRename(Response.json({ ok: true, workspace, result: { workspace } }), "a", workspace.name)).ok, true)
})

test("a description of another type is still refused, and hides only its own project", async () => {
  const damaged = { ...saved("bad"), brief: 7 }
  assert.equal(isBootstrapProject({ ok: true, workspace: damaged }, "bad"), false)
  assert.equal((await readCreatedProject(Response.json({ ok: true, workspace: damaged }))).ok, false)
  assert.equal((await readProjectRename(Response.json({ ok: true, workspace: damaged }), "bad", damaged.name)).ok, false)
  const mixed = { ok: true, workspaces: [damaged, saved("a")] }
  assert.deepEqual(ids(readBootstrapProjects(mixed)?.listed), ["a"])
  assert.deepEqual(readProjectDirectory(mixed)?.incomplete, true)
  assert.equal(readBootstrapProjects({ ok: true, workspaces: [damaged] }), null)
})
