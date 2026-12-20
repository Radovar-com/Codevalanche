import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("changes-only folds short context on request and restores the reading preference, never truncating a preview", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioDiff} from "@/app/studio/_components/CodevalancheStudioDiff"
      const patch="--- a/file\\n+++ b/file\\n@@ -1,3 +1,3 @@\\n beforeContext\\n-oldContent\\n+newContent\\n afterContext"
      const root=createRoot(document.getElementById("root"))
      root.render(<><CodevalancheStudioDiff patch={patch}/><CodevalancheStudioDiff patch={patch} truncated/></>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(5000)
  const only = page.getByTestId("diff-changes-only")
  const full = page.locator(".cv-diff").first()
  await only.waitFor()
  assert.equal(await only.count(), 1)
  await full.locator('[role="group"] button').nth(1).click()
  await only.click()
  for (const reload of [false,true]) {
    if (reload) { await page.reload(); await only.waitFor() }
    assert.equal(await only.getAttribute("aria-pressed"), "true")
    assert.equal(await full.locator('[role="group"] button').nth(1).getAttribute("aria-pressed"), "true")
    assert.equal(await full.locator(".cv-diff-fold").count(), 2)
    const text = await full.textContent()
    assert.match(text!, /oldContent/)
    assert.match(text!, /newContent/)
    assert.doesNotMatch(text!, /beforeContext|afterContext/)
    assert.match((await page.locator(".cv-diff").last().textContent())!, /beforeContext/)
    await full.locator(".cv-diff-fold button").first().click()
    assert.match((await full.textContent())!, /beforeContext/)
    assert.doesNotMatch((await full.textContent())!, /afterContext/)
  }
  await only.click()
  assert.match((await full.textContent())!, /afterContext/)
  assert.deepEqual(errors, [])
})
