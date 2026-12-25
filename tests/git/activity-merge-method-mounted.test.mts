import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestBar, type PullRequestBarEngine } from "../_helpers/conversationPullRequestBarFixture.mts"

const effective = (pullRequestMergeMethod: string) => ({ body: { ok: true, settings: { effective: { createDraftPullRequests: true, branchPrefix: "", pullRequestMergeMethod } } } })
const unreadable = { status: 500, body: { ok: false, code: "settings_unreadable" } }

test("Merge in Activity uses the merge method saved in Settings", async t => {
  const mount = await preparePullRequestBar(t)
  const merges = (calls: Awaited<ReturnType<typeof mount>>["calls"]) => calls.filter(call => call.method === "POST" && call.path.endsWith("/pull-requests/7"))

  for (const [name, first] of [["changed since Activity opened", effective("merge")], ["first read failed", unreadable]] as const) await t.test(name, async () => {
    let settings: { status?: number; body: Record<string, unknown> } = first
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7 }, special: request => request.query.view === "settings" ? settings : undefined }
    const { page, merge, merged, calls } = await mount(engine)
    await merge.waitFor()
    settings = effective("squash")
    await merge.click()
    await merged.waitFor()
    assert.deepEqual(merges(calls).map(call => call.body!.method), ["squash"])
    await page.close()
  })

  for (const [name, first] of [["never read", unreadable], ["read when Activity opened, not at Merge", effective("merge")]] as const) await t.test(`${name}: nothing is merged with a guessed method`, async () => {
    let settings: { status?: number; body: Record<string, unknown> } = first
    const engine: PullRequestBarEngine = { branch: "feature", changed: [], open: { feature: 7 }, special: request => request.query.view === "settings" ? settings : undefined }
    const { page, merge, calls } = await mount(engine)
    await merge.waitFor()
    settings = unreadable
    await merge.click()
    await page.locator("[data-sonner-toast]").first().waitFor()
    assert.deepEqual(merges(calls), [])
    await merge.waitFor()
    await page.close()
  })
})
