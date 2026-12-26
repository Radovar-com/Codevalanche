import assert from "node:assert/strict"
import { test } from "node:test"
import { type CodevalancheProfileIdentity } from "../../app/studio/_components/codevalancheProfileSettingsModel.ts"
import { openCodevalancheProfileHeader } from "../_helpers/codevalancheProfileHeader.mts"

const ada = { scopeKey: "A", displayName: "Ada", handle: "@ada" } as CodevalancheProfileIdentity
const beta = { scopeKey: "B", displayName: "Beta", handle: "@beta" } as CodevalancheProfileIdentity

test("a refused save opens the editor again with what was typed", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  assert.equal(page.name(), "Ada 1")
  await page.saves[0]!.answer(false)
  assert.equal(page.typed(), "Ada 1")
  assert.ok(page.saysNotSaved())
  page.press("cancel")
  assert.equal(page.name(), "Ada")
  page.press("edit"); page.type("Ada 1"); page.press("save")
  await page.saves[1]!.answer(true)
  assert.equal(page.name(), "Ada 1", "trying again works")
  page.close()
})

test("a refused save never replaces the newer text", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  page.press("edit"); page.type("Ada 2")
  await page.saves[0]!.answer(false)
  assert.equal(page.typed(), "Ada 2")
  assert.ok(page.saysNotSaved(), "the earlier save is still reported")
  page.press("cancel")
  assert.equal(page.name(), "Ada", "cancel goes back to the name that is really stored")
  page.close()
})

test("an older save's refusal does not reopen a newer save", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  page.press("edit"); page.type("Ada 2"); page.press("save")
  await page.saves[0]!.answer(false)
  assert.equal(page.name(), "Ada 2")
  await page.saves[1]!.answer(true)
  assert.equal(page.name(), "Ada 2")
  page.close()
})

test("when both saves are refused, the last text stays and cancel returns to the stored name", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  page.press("edit"); page.type("Ada 2"); page.press("save")
  await page.saves[0]!.answer(false)
  await page.saves[1]!.answer(false)
  assert.equal(page.typed(), "Ada 2")
  page.press("cancel")
  assert.equal(page.name(), "Ada")
  page.close()
})

test("a save that lands late keeps the newer text and becomes what cancel returns to", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  page.press("edit"); page.type("Ada 2")
  await page.saves[0]!.answer(true)
  assert.equal(page.typed(), "Ada 2")
  assert.ok(!page.saysNotSaved())
  page.press("save")
  await page.saves[1]!.answer(false)
  page.press("cancel")
  assert.equal(page.name(), "Ada 1")
  page.close()
})

test("a refusal belongs to its own account", async () => {
  const page = openCodevalancheProfileHeader(ada)
  page.press("edit"); page.type("Ada 1"); page.press("save")
  page.setIdentity(beta)
  page.press("edit"); page.type("Beta 1")
  await page.saves[0]!.answer(false)
  assert.equal(page.typed(), "Beta 1")
  assert.ok(!page.saysNotSaved())
  page.press("cancel")
  assert.equal(page.name(), "Beta")
  page.close()

  const back = openCodevalancheProfileHeader(ada)
  back.press("edit"); back.type("Ada 1"); back.press("save")
  back.setIdentity(beta); back.setIdentity(ada)
  back.press("edit"); back.type("Ada 3")
  await back.saves[0]!.answer(false)
  assert.equal(back.typed(), "Ada 3", "text typed after coming back stays too")
  back.close()
})
