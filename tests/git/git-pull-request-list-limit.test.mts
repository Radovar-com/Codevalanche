import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheStudioPullRequestListResponse } from "../../app/studio/_components/codevalancheStudioPullRequestReadClient.ts"

test("the list of open pull requests does not end at thirty", async t => {
  const asked: string[] = []
  t.mock.method(globalThis, "fetch", async (route: string) => { asked.push(route); return Response.json({ ok: true, pullRequests: [] }) })
  await readCodevalancheStudioPullRequestListResponse("demo")
  assert.equal(new URL(asked[0]!, "http://localhost").searchParams.get("limit"), "100")
})
