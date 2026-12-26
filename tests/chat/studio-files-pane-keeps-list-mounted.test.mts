import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioFilesPaneFixture } from "../_helpers/codevalancheStudioFilesPaneFixture.mts"

/* eslint-disable @typescript-eslint/no-explicit-any */
const TREE = '[data-codevalanche-pane-scroll="file-tree"]'

async function mount(t: TestContext) {
  const mounted = await openCodevalancheChromiumBundle(t, await buildCodevalancheStudioFilesPaneFixture())
  await mounted.page.getByText("a.ts", { exact: true }).waitFor()
  return mounted
}
const release = (page: any) => page.evaluate(() => { (window as any).holdReads = false; for (const go of (window as any).heldReads.splice(0)) go() })
const hold = (page: any) => page.evaluate(() => { (window as any).holdReads = true })
const waitHeld = (page: any) => page.waitForFunction(() => (window as any).heldReads.length > 0)

test("opening a file keeps the list, its scroll and an opened ignored folder; only the editor half loads", async t => {
  const { page, errors } = await mount(t)
  await page.getByRole("button", { name: /logs/ }).click()
  await page.getByText("inside.log", { exact: true }).waitFor()
  await page.locator(TREE).evaluate(node => { node.scrollTop = 300; (node as any).same = true })
  assert.equal(await page.locator(TREE).evaluate(node => node.scrollTop), 300)
  await hold(page)
  await page.getByText("file-00012.ts", { exact: true }).evaluate(node => (node.closest("button") as HTMLElement).click())
  await waitHeld(page)
  assert.equal(await page.locator(TREE).count(), 1, "the list stays while the file is read")
  assert.equal(await page.locator("section [data-screen-loading]").count(), 1, "the editor half says it is loading")
  assert.equal(await page.getByTestId("codevalanche-studio-file-empty-state").count(), 0, "the editor half does not ask for a file while one is loading")
  await release(page)
  await page.getByRole("textbox", { name: /file-00012\.ts/ }).waitFor()
  assert.deepEqual(await page.locator(TREE).evaluate(node => [node.scrollTop, (node as any).same]), [300, true])
  assert.equal(await page.getByText("inside.log", { exact: true }).count(), 1)
  assert.deepEqual(errors, [])
})

test("the new file form survives opening another file and closes once its file is created", async t => {
  const { page, errors } = await mount(t)
  await page.getByTestId("codevalanche-studio-create-file-open").click()
  await page.getByText("a.ts", { exact: true }).click()
  await page.getByRole("textbox", { name: /a\.ts/ }).waitFor()
  const form = page.getByTestId("codevalanche-studio-create-file-form")
  assert.equal(await form.count(), 1)
  await form.locator("input").last().fill("made.ts")
  await form.locator('button[type="submit"]').click()
  await page.getByRole("textbox", { name: /made\.ts/ }).waitFor()
  assert.equal(await form.count(), 0)
  assert.deepEqual(errors, [])
})

test("Search results stay on screen after one of them is opened", async t => {
  const { page, errors } = await mount(t)
  await page.getByTestId("code-workspace-mode-search").click()
  await page.locator("aside form input").first().fill("text")
  await page.locator("aside form").first().evaluate(form => (form as HTMLFormElement).requestSubmit())
  await page.getByTestId("search-replace-match-open").click()
  await page.getByRole("textbox", { name: /b\.ts/ }).waitFor()
  assert.equal(await page.getByTestId("search-replace-match-open").count(), 1)
  assert.deepEqual(errors, [])
})

test("another project, or another agent copy, never shows the list held before", async t => {
  const { page, errors } = await mount(t)
  await hold(page)
  for (const [project, copy, own] of [["beta", null, "only-beta.ts"], ["beta", "chat-2", "only-in-chat-2.ts"], ["alpha", null, "a.ts"]] as const) {
    await page.evaluate(([id, conversation]) => (window as any).openProject(id, conversation), [project, copy])
    await waitHeld(page)
    assert.equal(await page.locator(TREE).count(), 0)
    await release(page)
    await page.getByText(own, { exact: true }).waitFor()
    await hold(page)
  }
  assert.equal(await page.getByText("only-beta.ts", { exact: true }).count(), 0)
  assert.deepEqual(errors, [])
})
