// The project a window goes to was deleted elsewhere: it lands on Home as before, and one quiet line says why.
// The bootstrap, the shell, the chat and the start screen are the product's; the engine and the router are the test's.
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { mount } from "../_helpers/codevalancheNewTaskSendFixture.mts"
import { loadCodevalancheStudioBootstrap } from "../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts"

type Case = { confirmed?: boolean; removedElsewhere?: boolean; emptyHome?: boolean }
const WHY = "The project “Client site” was deleted."

async function goToGoneProject(t: TestContext, input: Case) {
  const { page } = await mount(t)
  page.setDefaultTimeout(30_000)
  await page.locator('[data-codevalanche-chat-conversation="old"]').waitFor()
  await page.evaluate(({ confirmed, removedElsewhere, emptyHome }) => {
    const world = window as any, boot = world.__boot, ask = window.fetch
    const gone = { id: "project-c", tenantId: "tenant", ownerId: "user", name: "Client site", slug: "c", rootDir: "C:/fixture/c", templateId: "general_code_project", createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z" }
    world.missed = 0
    world.homes = 0
    // The space for tasks is still being made: the start screen stays.
    window.fetch = (url, init) => emptyHome && String(url) === "/api/codevalanche/workspaces" && init?.method === "POST" ? new Promise(() => {}) : ask(url, init)
    world.__boot = async (request: any) => {
      const id = request.searchParams.get("workspaceId")
      if (id === "project-c") {
        world.missed++
        const { props } = await boot({ ...request, searchParams: new URLSearchParams("workspaceId=project-b&conversationId=b-old") })
        return { kind: "ready", ...(confirmed ? { projectNotFound: true } : {}), props: { ...props, selected: null, missingIdentity: { kind: "workspace", id } } }
      }
      if (id) {
        const answer = await boot(request)
        return { ...answer, props: { ...answer.props, workspaces: [...answer.props.workspaces, gone] } }
      }
      world.homes++
      const answer = await boot({ ...request, searchParams: new URLSearchParams("workspaceId=project-b&conversationId=b-old") })
      return emptyHome ? { ...answer, props: { ...answer.props, workspaces: [], selected: null } } : answer
    }
    if (removedElsewhere) localStorage.setItem("codevalanche-studio:removed-workspaces:v1", JSON.stringify(["project-c"]))
  }, input)
  // The list on screen names the project before it goes.
  await page.evaluate(() => history.pushState({}, "", "/studio?workspaceId=project-b&conversationId=b-old"))
  await page.locator('[data-codevalanche-chat-conversation="b-old"]').waitFor()
  await page.evaluate(() => history.pushState({}, "", "/studio?workspaceId=project-a&conversationId=old"))
  await page.locator('[data-codevalanche-chat-conversation="old"]').waitFor()
  await page.evaluate(() => history.pushState({}, "", "/studio?workspaceId=project-c&conversationId=any"))
  await page.waitForFunction(() => (window as any).homes === 1)
  if (input.emptyHome) await page.getByTestId("codevalanche-start-task-form").waitFor()
  else await page.locator('[data-codevalanche-chat-conversation="b-old"]').waitFor()
  await page.evaluate(() => window.probe.settled())
  return page
}

test("a project confirmed as deleted: Home says so once, quietly, and the next action clears it", async t => {
  const page = await goToGoneProject(t, { confirmed: true })
  const line = page.getByRole("status").filter({ hasText: WHY })
  assert.equal(await line.count(), 1)
  assert.equal(await page.getByRole("alert").filter({ hasText: WHY }).count(), 0)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(await line.getByRole("button").count(), 0)
  const box = page.locator("textarea").first()
  await box.fill("Go on with this")
  await box.press("Enter")
  await line.waitFor({ state: "detached" })
})

test("a project another window deleted is named at once, without asking for it again", async t => {
  const page = await goToGoneProject(t, { removedElsewhere: true })
  assert.equal(await page.getByRole("status").filter({ hasText: WHY }).count(), 1)
  assert.equal(await page.evaluate(() => (window as any).missed), 1)
})

test("the start screen says it too", async t => {
  const page = await goToGoneProject(t, { confirmed: true, emptyHome: true })
  assert.equal(await page.getByRole("status").filter({ hasText: WHY }).count(), 1)
})

test("a project that could not be read is not called deleted", async t => {
  const page = await goToGoneProject(t, {})
  assert.equal(await page.getByText("was deleted").count(), 0)
})

test("only the server's own 'no such project' counts as not found", async () => {
  const answers: Record<string, () => Response | Promise<Response>> = {
    // As `route_error_response` sends it: this route does not publish the code.
    gone: () => Response.json({ ok: false, error: "Workspace not found." }, { status: 404 }),
    offline: () => Promise.reject(new TypeError("Failed to fetch")),
    busy: () => Response.json({ ok: false, error: "native_busy" }, { status: 503 }),
    noRoute: () => new Response("not found", { status: 404 }),
  }
  const found: Record<string, boolean> = {}
  for (const [name, answer] of Object.entries(answers)) {
    const result = await loadCodevalancheStudioBootstrap({
      searchParams: new URLSearchParams("workspaceId=p1"), subject: { tenantId: "t", userId: "u" },
      fetcher: async url => url === "/api/codevalanche/workspaces" ? Response.json({ ok: true, workspaces: [] }) : answer(),
    })
    assert.equal(result.kind, "ready")
    found[name] = result.kind === "ready" && result.projectNotFound === true
  }
  assert.deepEqual(found, { gone: true, offline: false, busy: false, noRoute: false })
})

test("a window opened without a link asks about the saved project only while it shows it", async () => {
  const ask = async (shownWorkspaceId?: string) => {
    const reads: string[] = []
    const result = await loadCodevalancheStudioBootstrap({
      searchParams: new URLSearchParams(), subject: { tenantId: "t", userId: "u" }, shownWorkspaceId,
      fetcher: async url => {
        reads.push(url)
        if (url === "/api/codevalanche/workspaces") return Response.json({ ok: true, workspaces: [] })
        if (url.includes("session-recovery")) return Response.json({ ok: true, configured: true, plan: { session: { project: { workspaceId: "p1" }, conversationId: "c1" } } })
        return Response.json({ ok: false, error: "Workspace not found." }, { status: 404 })
      },
    })
    return { confirmed: result.kind === "ready" && result.projectNotFound === true, asked: reads.includes("/api/codevalanche/workspaces/p1") }
  }
  assert.deepEqual(await ask("p1"), { confirmed: true, asked: true })
  assert.deepEqual(await ask(), { confirmed: false, asked: false })
})
