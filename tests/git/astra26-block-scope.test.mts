import assert from "node:assert/strict"
import test from "node:test"
import { changesEntry, changesStatus, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Changes keeps the numbered block distinct from another selected file when staging and unstaging by keyboard", async t => {
  const mount = await prepareChangesPanel(t)
  const css = await onboardingBrowserCss()
  const headers = ["@@ -1 +1 @@", "@@ -12 +12 @@"]
  const ambiguous: string[] = []
  for (const action of ["stage", "unstage"] as const) {
    const group = action === "stage" ? "unstaged" : "staged"
    const rows = ["one.txt", "two.txt"].map(path => group === "unstaged" ? changesEntry(path)
      : { ...changesEntry(path, " "), indexStatus: "M" })
    const changes = changesStatus({ [group]: rows })
    const { page, calls, errors } = await mount(request => {
      if (request.query.view === "changes") return { body: { ok: true, changes } }
      if (request.query.view === "diff") return { body: { ok: true, diff: {
        binary: false, hunksShown: true,
        whitespace: { ignoreWhitespace: false, persistedDefault: false, source: "default" },
        whitespaceControl: { label: "Ignore whitespace", pressed: false, nextOverrideParam: "1", overrideNotice: null },
        patch: headers[0] + "\n-old\n+new\n" + headers[1] + "\n-before\n+after\n",
        hunks: headers.map((header, index) => ({ index, header, added: 1, deleted: 1 })),
      } } }
      if (request.method === "POST") return { body: { ok: true, changes: { ...changes, statusToken:"updated" } } }
    })
    await page.setViewportSize({ width: 530, height: 900 })
    await page.addStyleTag({ content: css })
    const selected = page.getByTestId("git-change-select-" + group + ":two.txt")
    await selected.check()
    await page.getByTestId("git-change-open-" + group + ":one.txt").press("Enter")
    const first = page.getByTestId("git-changes-hunk-" + action + "-0")
    const second = page.getByTestId("git-changes-hunk-" + action + "-1")
    await second.waitFor()
    const files = page.getByTestId("git-changes-" + action)
    await files.waitFor()
    assert.ok(await selected.isChecked())
    assert.equal(await page.getByTestId("git-change-row-" + group + ":one.txt").getAttribute("data-active"), "true")
    const posts = () => calls.filter(c => c.method === "POST").map(c => c.body)
    await files.focus()
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/block-scope-" + action + "-1.png", animations:"disabled"})
    await first.focus()
    for (let i = 0; i < 5; i++) {
      if (await second.evaluate(el => document.activeElement === el)) break
      await page.keyboard.press("Tab")
    }
    assert.ok(await second.evaluate(el => document.activeElement === el && el.matches(":focus-visible")))
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/block-scope-" + action + "-2.png", animations:"disabled"})
    for (const [index, control] of [first, second].entries()) {
      const label = await control.ariaSnapshot()
      t.diagnostic(action + " " + (index + 1) + " " + label)
      const name = new RegExp("\\b" + (index + 1) + "\\b")
      if (!await control.and(page.getByRole("button", { name })).count()) ambiguous.push(label)
    }
    assert.equal(posts().length, 0)
    await page.keyboard.press("Enter")
    await page.getByTestId("git-changes-hunks").waitFor({ state: "detached" })
    assert.deepEqual(posts(), [{ expectedRepositoryRoot: "/demo", action: action + "-hunk", path: "one.txt",
      group, hunkIndex: 1, hunkHeader: headers[1], statusToken: "token" }])
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.deepEqual(ambiguous, [], "the accessible name of each block action must identify its own block number")
})
