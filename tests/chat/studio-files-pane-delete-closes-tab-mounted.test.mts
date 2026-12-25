import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioFilesPaneFixture } from "../_helpers/codevalancheStudioFilesPaneFixture.mts"

/* eslint-disable @typescript-eslint/no-explicit-any */
async function openFiles(t: TestContext, names: string[]) {
  const mounted = await openCodevalancheChromiumBundle(t, await buildCodevalancheStudioFilesPaneFixture())
  for (const name of names) {
    await mounted.page.locator("aside").getByText(name, { exact: true }).click()
    await mounted.page.getByRole("textbox", { name: new RegExp(name) }).waitFor()
  }
  return mounted
}
const tabs = (page: any) => page.getByTestId("codevalanche-pane-files-tabs").getByRole("tab").allInnerTexts()
async function askToDelete(page: any, name: string) {
  await page.getByRole("button", { name: new RegExp(`actions.*${name}|${name}.*actions`, "i") }).click()
  await page.getByRole("menuitem", { name: "Delete" }).click()
  const dialog = page.getByTestId("codevalanche-delete-file-confirmation")
  await dialog.locator("input").fill(name)
  await page.getByTestId("codevalanche-delete-file-confirmation-confirm").click()
}

test("deleting the open file closes its tab and shows its neighbour, like closing the tab", async t => {
  const { page, errors } = await openFiles(t, ["a.ts", "b.ts"])
  assert.deepEqual(await tabs(page), ["a.ts", "b.ts"])
  await askToDelete(page, "b.ts")
  await page.getByRole("textbox", { name: /a\.ts/ }).waitFor()
  assert.deepEqual(await tabs(page), ["a.ts"])
  assert.equal(await page.getByRole("textbox", { name: /a\.ts/ }).inputValue(), "text of a")
  assert.equal(await page.locator("aside").getByText("b.ts", { exact: true }).count(), 0)
  await askToDelete(page, "a.ts")
  await page.getByTestId("codevalanche-studio-file-empty-state").waitFor()
  assert.equal(await page.getByTestId("codevalanche-pane-files-tabs").count(), 0)
  assert.equal(await page.evaluate(() => (window as any).requests.some((r: any) => r.method === "PUT")), false)
  assert.deepEqual(errors, [])
})

test("a deleted file leaves the list at once, also from an opened ignored folder", async t => {
  const { page, errors } = await openFiles(t, ["a.ts", "b.ts"])
  await page.evaluate(() => { (window as any).holdReads = true })
  await askToDelete(page, "b.ts")
  await page.waitForFunction(() => (window as any).heldReads.length > 0)
  assert.equal(await page.locator("aside").getByText("a.ts", { exact: true }).count(), 1)
  assert.equal(await page.locator("aside").getByText("b.ts", { exact: true }).count(), 0)
  await page.evaluate(() => { (window as any).holdReads = false; for (const go of (window as any).heldReads.splice(0)) go() })
  await page.getByRole("textbox", { name: /a\.ts/ }).waitFor()

  await page.getByRole("button", { name: /logs/ }).click()
  await page.locator("aside").getByText("inside.log", { exact: true }).click()
  await page.getByRole("textbox", { name: /inside\.log/ }).waitFor()
  await askToDelete(page, "logs/inside.log")
  await page.getByRole("textbox", { name: /a\.ts/ }).waitFor()
  await page.locator("aside").getByText("inside.log", { exact: true }).waitFor({ state: "detached" })
  assert.equal(await page.getByRole("button", { name: /logs/ }).getAttribute("aria-expanded"), "true")
  assert.deepEqual(errors, [])
})

test("unsaved text is asked about before the delete, and keeping it keeps the file and its tab", async t => {
  const { page, errors } = await openFiles(t, ["a.ts"])
  await page.getByRole("textbox", { name: /a\.ts/ }).fill("not saved yet")
  await askToDelete(page, "a.ts")
  const discard = page.getByTestId("file-editor-discard-changes-confirm")
  await discard.waitFor()
  await discard.getByRole("button", { name: "Cancel" }).click()
  await discard.waitFor({ state: "detached" })
  await page.getByTestId("codevalanche-delete-file-confirmation").getByRole("button", { name: "Cancel" }).click()
  await page.getByTestId("codevalanche-delete-file-confirmation").waitFor({ state: "detached" })
  assert.equal(await page.evaluate(() => (window as any).disk.alpha["a.ts"]), "text of a")
  assert.deepEqual(await tabs(page), ["a.ts"])
  assert.equal(await page.locator("textarea").inputValue(), "not saved yet")
  assert.deepEqual(errors, [])
})
