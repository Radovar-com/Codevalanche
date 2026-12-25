import assert from "node:assert/strict"
import test from "node:test"
import { seedStaticStudioRendererPreferences } from "../../desktop/studio-static/components/staticStudioRendererPreferences.ts"
import { createEmptyStudioAppUiStateDocument } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  configureCodevalancheErrorReports,
  readCodevalancheErrorReportsConsent,
} from "../../lib/codevalanche/errorReports/codevalancheErrorReports.ts"

function cache() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

test("renderer consent and appearance follow the owner", (t) => {
  const storage = cache()
  t.after(() => configureCodevalancheErrorReports({ storage: null, fetch: null }))
  configureCodevalancheErrorReports({ storage, fetch: null })
  const seed = (userId: string, consent: boolean, theme: string) => {
    const owner = { tenantId: "lab", userId }
    seedStaticStudioRendererPreferences({
      ...createEmptyStudioAppUiStateDocument(owner),
      rendererPreferences: { "codevalanche.error-reports.consent": String(consent), theme },
    }, owner, storage)
    return [readCodevalancheErrorReportsConsent(), storage.getItem("theme")]
  }

  assert.deepEqual(seed("one", true, "dark"), [true, "dark"])
  storage.setItem("codevalanche.error-reports.queue", "first only")
  storage.setItem("codevalanche.studio.activity-inbox.v2", "inbox one")
  assert.deepEqual(seed("two", false, "light"), [false, "light"])
  assert.equal(storage.getItem("codevalanche.error-reports.queue"), null)
  assert.equal(storage.getItem("codevalanche.studio.activity-inbox.v2"), null)
  assert.deepEqual(seed("one", true, "dark"), [true, "dark"])
  assert.equal(storage.getItem("codevalanche.studio.activity-inbox.v2"), "inbox one")

  const fresh = { tenantId: "lab", userId: "new" }
  seedStaticStudioRendererPreferences(createEmptyStudioAppUiStateDocument(fresh), fresh, storage)
  assert.equal(readCodevalancheErrorReportsConsent(), false)
  assert.equal(storage.getItem("theme"), null)
  assert.deepEqual(seed("one", false, "dark"), [false, "dark"])
  storage.setItem("theme", "light")
  assert.deepEqual(seed("one", false, "dark"), [false, "light"])
  seedStaticStudioRendererPreferences(null, fresh, storage)
  assert.equal(storage.getItem("theme"), null)
  assert.equal(readCodevalancheErrorReportsConsent(), false)
})
