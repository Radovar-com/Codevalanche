import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { type CodevalancheProfileIdentity } from "../../app/studio/_components/codevalancheProfileSettingsModel.ts"
import { openCodevalancheProfileHeader } from "../_helpers/codevalancheProfileHeader.mts"

const stored = "data:image/png;base64,T0xE"
const ada = { scopeKey: "A", displayName: "Ada", handle: "@ada" } as CodevalancheProfileIdentity
const file = (text: string) => ({ type: "image/png", size: 3, text })
const url = (text: string) => `data:image/png;base64,${btoa(text)}`

/** Files are read when the test says so, in any order. */
const reads: { text: string; finish: () => void; fail: () => void }[] = []
class Reader {
  result: string | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  readAsDataURL(photo: { text: string }) {
    reads.push({ text: photo.text, finish: () => { this.result = url(photo.text); this.onload?.() }, fail: () => this.onerror?.() })
  }
}
const globals = globalThis as { FileReader?: unknown }
const original = globals.FileReader
before(() => { globals.FileReader = Reader })
after(() => { globals.FileReader = original })

function editing(identity = ada) {
  reads.length = 0
  const page = openCodevalancheProfileHeader(identity)
  page.press("edit")
  return page
}

test("the photo chosen last is kept, whichever file is read first", () => {
  for (const order of [[0, 1], [1, 0]]) {
    const page = editing()
    page.choosePhoto(file("one")); page.choosePhoto(file("two"))
    for (const index of order) reads[index]!.finish()
    assert.equal(page.photo(), url("two"), `read in the order ${order}`)
    page.close()
  }
})

test("a second file that cannot be used says so and leaves the first photo", () => {
  for (const firstArrives of ["before", "after"]) {
    const page = editing()
    page.choosePhoto(file("one"))
    if (firstArrives === "before") reads[0]!.finish()
    page.choosePhoto({ type: "text/plain", size: 3 })
    if (firstArrives === "after") reads[0]!.finish()
    assert.equal(page.photo(), url("one"))
    assert.ok(page.photoError(), "the refused file is still explained")
    page.close()
  }
})

test("a photo that cannot be read says so, unless another was chosen after it", () => {
  const page = editing()
  page.choosePhoto(file("one"))
  reads[0]!.fail()
  assert.ok(page.photoError())
  page.choosePhoto(file("two"))
  assert.equal(page.photoError(), undefined)
  page.choosePhoto(file("three"))
  reads[1]!.fail()
  assert.equal(page.photoError(), undefined)
  reads[2]!.finish()
  assert.equal(page.photo(), url("three"))
  page.close()
})

test("removing the photo, Cancel, Save and another account all end a read still on its way", () => {
  const removed = editing({ ...ada, avatarImageDataUrl: stored })
  assert.equal(removed.photo(), stored)
  removed.choosePhoto(file("one"))
  removed.removePhoto()
  reads[0]!.finish()
  assert.equal(removed.photo(), undefined)
  removed.close()

  const cancelled = editing()
  cancelled.choosePhoto(file("one"))
  cancelled.press("cancel"); cancelled.press("edit")
  reads[0]!.finish()
  assert.equal(cancelled.photo(), undefined)
  cancelled.close()

  const saved = editing()
  saved.type("Ada 1"); saved.choosePhoto(file("one"))
  saved.press("save"); saved.press("edit")
  reads[0]!.finish()
  assert.equal(saved.photo(), undefined)
  saved.close()

  const switched = editing()
  switched.choosePhoto(file("one"))
  switched.setIdentity({ ...ada, scopeKey: "B" }); switched.press("edit")
  reads[0]!.finish()
  assert.equal(switched.photo(), undefined)
  switched.close()
})
