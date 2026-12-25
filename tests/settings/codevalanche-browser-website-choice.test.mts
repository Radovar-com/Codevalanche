import assert from "node:assert/strict"
import { test } from "node:test"

import {
  normalizeCodevalancheDesktopBrowserSettings,
  resolveCodevalancheDesktopBrowserSiteConsent,
} from "../../lib/desktop/settings/browserSettings.ts"

test("a websites choice that was never made opens sites, and a saved one is followed", () => {
  for (const [raw, expected] of [
    [undefined, "allow"],
    [{}, "allow"],
    [{ openWebsites: "allow" }, "allow"],
    [{ openWebsites: "ask" }, "ask"],
    [{ openWebsites: "block" }, "block"],
  ] as const) {
    assert.equal(normalizeCodevalancheDesktopBrowserSettings(raw).openWebsites, expected, JSON.stringify(raw))
  }
})

test("a saved websites choice that is none of the three asks; it never allows", () => {
  for (const openWebsites of ["BLOCK", "", null, true, {}]) {
    const settings = normalizeCodevalancheDesktopBrowserSettings({ openWebsites })
    assert.equal(
      resolveCodevalancheDesktopBrowserSiteConsent(settings, "openWebsites", "https://example.com"),
      "ask",
      JSON.stringify(openWebsites),
    )
  }
})
