import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer, changesEntry } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, gate, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

const entry = `
  import { useState } from "react"
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
  function Projects() {
    const [id, open] = useState("first")
    return <>
      <button onClick={() => open("first")}>Open first</button><button onClick={() => open("second")}>Open second</button>
      <CodevalancheStudioGitChangesPanel workspaceId={id}/>
    </>
  }
  createRoot(document.getElementById("root")).render(<Projects/>)
`
const projectOf = (path: string) => path.split("/")[4]!

for (const refused of [false, true]) {
  test(`a commit that ${refused ? "is refused" : "ends"} after another project was opened touches only its own project`, async t => {
    const pending = gate(), answered = gate()
    let committed = false
    const { page, calls, errors } = await mountGitPanel(await launchGitPanelBrowser(t), await bundleGitPanel(entry), async request => {
      const project = projectOf(request.path)
      const changes = (list: string[], statusToken: string) => ({ repositoryRoot: `/${project}`, branch: "main", headSha: "a".repeat(40), statusToken,
        staged: [], unstaged: list.map(name => changesEntry(name)), untracked: [],
        diffTotals: { staged: null, unstaged: null } })
      const real = changesAnswer({ ...request, method: "GET", query: { view: "changes" } }) as { body: { changes: { diffTotals: object } } }
      const read = (list: string[], token: string) => ({ ...changes(list, token), diffTotals: real.body.changes.diffTotals })
      if (request.body?.action === "commit") {
        await pending.opened
        queueMicrotask(answered.open)
        if (refused) return { status: 409, body: { ok: false, code: "status_stale", error: "status_stale" } }
        committed = true
        return { body: { ok: true, commit: { sha: "c".repeat(40), message: "First words", committedPaths: ["one.txt"] },
          changes: { ...read(["two.txt"], "after"), headSha: "c".repeat(40) } } }
      }
      if (request.query.view === "changes") return { body: { ok: true, changes: project === "second" ? read(["other.txt"], "second")
        : read(committed ? ["two.txt"] : ["one.txt", "two.txt"], committed ? "after" : "before") } }
      return changesAnswer(request)
    })
    const file = (name: string) => page.getByTestId(`git-change-open-unstaged:${name}`)
    const message = page.getByTestId("git-commit-message")
    await page.getByTestId("git-change-select-unstaged:one.txt").check()
    await message.fill("First words")
    await page.getByTestId("git-commit-submit").click()
    while (!calls.some(call => call.body?.action === "commit")) await page.evaluate(() => new Promise(requestAnimationFrame))

    await page.getByRole("button", { name: "Open second" }).click()
    await file("other.txt").waitFor()
    await page.getByTestId("git-change-select-unstaged:other.txt").check()
    assert.equal(await message.inputValue(), "", "the words of the first project stay in it")
    await message.fill("Second words")
    pending.open()
    await answered.opened
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

    // The second project shows its own files, its own ticks and words, and no answer meant for the first.
    assert.deepEqual([await file("other.txt").count(), await file("two.txt").count()], [1, 0])
    assert.equal(await page.getByTestId("git-change-select-unstaged:other.txt").isChecked(), true)
    assert.equal(await message.inputValue(), "Second words")
    assert.equal(await page.getByTestId("git-commit-result").count(), 0)
    assert.equal(await page.getByTestId("git-changes-error").count(), 0)
    const sent = calls.filter(call => call.method === "POST")
    assert.deepEqual(sent.map(call => [projectOf(call.path), call.body?.expectedRepositoryRoot]), [["first", "/first"]])

    // Back in the first one, the words are gone only if the commit was made.
    await page.getByRole("button", { name: "Open first" }).click()
    await file("two.txt").waitFor()
    assert.equal(await file("one.txt").count(), refused ? 1 : 0)
    await page.getByTestId("git-change-select-unstaged:two.txt").check()
    assert.equal(await message.inputValue(), refused ? "First words" : "")
    assert.deepEqual(errors, [])
  })
}
