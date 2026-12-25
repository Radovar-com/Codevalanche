import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"

test("looking at another Git tab keeps the hunk being edited", async t => {
  const mount = await prepareChangesPanel(t)
  const { page, open, editor, calls, errors } = await mount()
  await open("one.txt").click()
  await page.getByRole("button", { name: /edit/iu }).first().click()
  await editor.fill("my unsaved words")
  for (const tab of ["Branches", "Compare", "History"]) {
    await page.getByTestId("git-changes-tabs").getByText(tab, { exact: true }).click()
    await editor.waitFor({ state: "hidden" })
    assert.equal(await open("one.txt").isVisible(), false)
    await page.getByTestId("git-changes-tabs").getByText("Changes", { exact: true }).click()
    await editor.waitFor()
    assert.equal(await editor.inputValue(), "my unsaved words")
  }
  await page.getByRole("button", { name: "Save" }).click()
  await editor.waitFor({ state: "detached" })
  assert.equal(calls.find(call => call.method === "PUT")!.body!.content, "my unsaved words\n")
  assert.deepEqual(errors, [])
})
