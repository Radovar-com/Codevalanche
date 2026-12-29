import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 27 Dec 2026: after an update to a version without notes of its own, the news opened as a window
// half a second after the start. It took the keyboard from the person already writing, and a Space
// from their text pressed "Got it".
test("the news of a version without notes waits in the corner and leaves the keyboard where it was", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheDesktopWhatsNewGate } from "@/app/studio/settings/_components/CodevalancheDesktopWhatsNewGate"
      // The language setting is read from the shell, which this page does not have.
      window.fetch = async () => new Response("{}", { status: 503 })
      localStorage.setItem("codevalanche.desktop.release-history.last-seen", "1.0.0")
      createRoot(document.getElementById("root")).render(<><textarea autoFocus /><CodevalancheDesktopWhatsNewGate onViewHistory={() => {}} /></>)
      window.__ready = true
    `,
    stubsByModule: {
      "lib/desktop/codevalancheDesktopInformation": `
        const entry = (version, text) => ({ version, releaseDate: "2026-12-27", dateLabel: "27 Dec 2026", sections: [{ title: "Fixes", items: [{ text, tone: "default" }] }], isEmpty: false })
        exports.fetchReleaseInformation = async () => ({ currentVersion: "1.0.1", displayVersion: "1.0.1", invalidEntries: 0, entries: [entry("1.0.1", "A repair."), entry("1.0.0", "First.")] })`,
      "lib/desktop/codevalancheDesktopWhatsNewNotes": "exports.CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES = []",
      "lib/desktop/codevalancheDesktopWhatsNewOnline": "exports.fetchCodevalancheDesktopWhatsNewOnline = async () => null",
    },
  }))
  await page.keyboard.type("two words")
  const card = page.getByTestId("codevalanche-desktop-whats-new-card")
  await card.waitFor({ timeout: 5000 })
  await page.keyboard.type(" and more")
  assert.equal(await page.locator("textarea").inputValue(), "two words and more")
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.match(await card.innerText(), /1\.0\.1/u)

  await card.locator('[data-action="open-whats-new"]').click()
  await page.getByRole("dialog").getByText("A repair.").waitFor({ timeout: 5000 })
  await page.locator('[data-action="acknowledge-whats-new"]').click()
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 })
  assert.equal(await card.count(), 0)
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche.desktop.release-history.last-seen")), "1.0.1")
  assert.deepEqual(errors, [])
})
