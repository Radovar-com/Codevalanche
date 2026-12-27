// The sidebar asked for the automation runs of every project at once. The engine refuses more than 64
// projects, so from the 65th on no project had an answer and automation runs showed among the tasks.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { fetchCodevalancheStudioAutomationRunOwnership } from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"

const routes = fs.readFileSync(new URL("../../desktop/domains/automations/src/routes.rs", import.meta.url), "utf8")
const { AUTOMATION_OWNERSHIP_PROJECTS: most } = await import("../../lib/generated/contracts/wire-constants/wire-constants.ts")
test("the project batch size follows the active root count check", () => {
  assert.match(routes, /if roots\.len\(\) > AUTOMATION_OWNERSHIP_PROJECTS \{\s*return Err\(DomainError::new\(400, "too_many_workspace_roots"\)\)/u)
  assert.equal(most, Number(/const AUTOMATION_OWNERSHIP_PROJECTS: usize = (\d+)/u.exec(routes)?.[1]))
})
assert.ok(Number.isSafeInteger(most) && most > 0, "positive size before scheduling batches")

for (const count of [1, most, most + 1, most * 2 + 1]) {
  test(`every one of ${count} projects gets its answer`, async (t) => {
    const asked: number[] = []
    t.mock.method(globalThis, "fetch", async (target: string | URL) => {
      const ids = new URL(target, "https://engine.invalid").searchParams.getAll("workspaceId")
      asked.push(ids.length)
      // As routes.rs answers it.
      if (ids.length > most) return Response.json({ ok: false, error: "too_many_workspace_roots" }, { status: 400 })
      return Response.json({ ok: true, workspaces: ids.map(workspaceId => ({ workspaceId, ok: true, runs: [{ automationId: `a-${workspaceId}` }] })) })
    })
    const workspaces = Array.from({ length: count }, (_, index) => ({ id: `p${index}`, rootDir: `/projects/${index}` }))
    const answers = await fetchCodevalancheStudioAutomationRunOwnership({ workspaces })
    assert.deepEqual([...answers], workspaces.map(({ id }) => [id, [{ automationId: `a-${id}` }]]))
    assert.equal(asked.length, Math.ceil(count / most))
  })
}
