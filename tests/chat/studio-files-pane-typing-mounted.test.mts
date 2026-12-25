import assert from "node:assert/strict"
import test from "node:test"
import { openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioFilesPaneFixture } from "../_helpers/codevalancheStudioFilesPaneFixture.mts"

/* eslint-disable @typescript-eslint/no-explicit-any */
test("typing in the editor does not read or draw the file list again; the list still follows the open file and the filter", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheStudioFilesPaneFixture())
  await page.evaluate(() => { (window as any).countRowReads = true })
  await page.locator("aside").getByText("a.ts", { exact: true }).click()
  const editor = page.getByRole("textbox", { name: /a\.ts/ })
  await editor.waitFor()
  const reads = await page.evaluate(() => (window as any).rowReads)
  assert.ok(reads > 0, "the list is read once for the open file")
  await editor.press("End")
  await editor.pressSequentially(" and more")
  assert.equal(await editor.inputValue(), "text of a and more")
  assert.equal(await page.evaluate(() => (window as any).rowReads), reads)

  // A row chosen after typing meets today's buffer: the unsaved text is asked about.
  await page.locator("aside").getByText("b.ts", { exact: true }).click()
  const discard = page.getByTestId("file-editor-discard-changes-confirm")
  await discard.waitFor()
  await page.getByTestId("file-editor-discard-changes-confirm-confirm").click()
  await page.getByRole("textbox", { name: /b\.ts/ }).waitFor()
  await page.locator('[data-codevalanche-pane-focus="files-filter"]').fill("00012")
  await page.locator("aside").getByText("a.ts", { exact: true }).waitFor({ state: "detached" })
  assert.equal(await page.locator("aside").getByText("file-00012.ts", { exact: true }).count(), 1)
  assert.deepEqual(errors, [])
})
