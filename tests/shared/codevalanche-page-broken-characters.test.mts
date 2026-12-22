import assert from "node:assert/strict"
import { test } from "node:test"

import { indexEditablePage, editedPageSource } from "../../lib/desktop/codevalanchePageEdits.ts"
import { findCodevalanchePageProposals } from "../../lib/desktop/codevalanchePageProposals.ts"

// GHSA-wp8c-jm64-5g84: two low surrogates in a row made the HTML parser throw.
const broken = "\uDC00\uDC00"
const page = (text: string) => `<!doctype html><html><head><title>t</title></head><body><h1>Hello ${broken}</h1><p>${text}</p></body></html>`

test("a page with broken characters still opens, compares and saves", () => {
  const index = indexEditablePage(page("one"))
  assert.ok(index.targets.size > 0)
  assert.equal(editedPageSource(index, []), page("one"))
  assert.doesNotThrow(() => findCodevalanchePageProposals(page("one"), page("two")))
})
