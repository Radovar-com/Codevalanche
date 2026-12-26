import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"

const full = "@@ -1 +1 @@\n-    call()\n+        call()\n@@ -9 +9 @@\n-old\n+new\n"
const hunks = [{ index: 0, header: "@@ -1 +1 @@", added: 1, deleted: 1 }, { index: 1, header: "@@ -9 +9 @@", added: 1, deleted: 1 }]
/** `git.rs` view=diff, for a file whose first change is only in spacing. */
const spacing = (hiding: boolean) => ({ body: { ok: true, diff: { patch: hiding ? "@@ -9 +9 @@\n-old\n+new\n" : full, binary: false, hunksShown: !hiding, hunks,
  whitespace: { ignoreWhitespace: hiding, persistedDefault: true, source: "default" },
  whitespaceControl: { label: "Ignore whitespace", pressed: hiding, nextOverrideParam: hiding ? "0" : "1", overrideNotice: null } } } })

test("a diff that hides spacing offers its parts only after the whole diff is on screen", async t => {
  const mount = await prepareChangesPanel(t)
  const { page, open, error, calls } = await mount(({ query }) => query.view === "diff" ? spacing(query.ignoreWhitespace !== "0") : undefined)
  await open("one.txt").click()
  await page.getByTestId("git-changes-hunks-hidden").waitFor()
  for (const action of ["stage", "discard"]) assert.equal(await page.getByTestId(`git-changes-hunk-${action}-0`).count(), 0)

  await page.getByTestId("git-changes-ignore-whitespace").click()
  await page.getByTestId("git-changes-hunk-discard-0").click()
  assert.equal(await page.getByTestId("git-changes-hunks-hidden").count(), 0)
  await page.getByTestId("git-changes-hunk-discard-confirm-yes").click()
  await error.waitFor()
  const sent = calls.filter(call => call.method === "POST").map(call => call.body)
  assert.deepEqual(sent.map(body => [body!.action, body!.hunkIndex, body!.hunkHeader]), [["discard-hunk", 0, "@@ -1 +1 @@"]])
})

test("a commit refused for a removed file still on disk says so", async t => {
  const mount = await prepareChangesPanel(t)
  const { page, error } = await mount(({ method }) => method === "POST"
    ? { status: 400, body: { ok: false, code: "removed_file_on_disk", error: "codevalanche_workspace_git_removed_file_on_disk: a.txt" } } : undefined)
  await page.getByTestId("git-change-select-unstaged:one.txt").click()
  await page.getByTestId("git-commit-message").fill("words")
  await page.getByTestId("git-commit-submit").click()
  await error.getByText("still on disk").waitFor()
})

test("a file and a folder with the same path require a complete selection", async t => {
  const mount = await prepareChangesPanel(t)
  const { page, error } = await mount(({ method }) => method === "POST"
    ? { status: 400, body: { ok: false, code: "selection_path_overlap", error: "codevalanche_workspace_git_selection_path_overlap: a.txt" } } : undefined)
  await page.getByTestId("git-change-select-unstaged:one.txt").click()
  await page.getByTestId("git-commit-message").fill("words")
  await page.getByTestId("git-commit-submit").click()
  await error.getByText("Select the entire change").waitFor({ timeout: 5000 })
})
