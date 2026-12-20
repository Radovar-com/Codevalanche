import { expect, type Page } from "@playwright/test"
import { PLAYLIST_TEST_IDS as ids } from "../../components/ui/test-ids.ts"

/** Use the existing preview when it is on screen; open UI controls only when needed. */
export async function expectManagedPreview(page: Page, url: string, marker: string) {
  const frame = page.getByTestId(ids.previewFrame)
  if (!(await frame.isVisible())) {
    const browser = page.getByTestId("codevalanche-pane-bar-browser")
    await browser.click({ trial: true })
    if (await browser.getAttribute("aria-pressed") !== "true") await browser.click()
    await expect(browser).toHaveAttribute("aria-pressed", "true")
    // Opening the pane and receiving the agent's Preview are asynchronous.
    // Re-observe all real UI states instead of committing to a missing Home row.
    await expect.poll(async () => {
      if (await frame.isVisible()) return true
      // The title is the real tab URL; the provider's tab ID is never guessed.
      const tab = page.getByTestId("codevalanche-browser-tab").locator(`button[data-native-tab-id][title=${JSON.stringify(url)}]`)
      if (await tab.isVisible()) await tab.click()
      else {
        const row = page.getByTestId("codevalanche-browser-home-preview-row")
        if (await row.isVisible()) await row.click()
      }
      return frame.isVisible()
    }, { timeout: 20_000, message: "Preview-ul gestionat trebuie să poată fi deschis prin interfață." }).toBe(true)
  }
  await expect(frame).toHaveCount(1)
  await expect(frame).toBeVisible({ timeout: 15_000 })
  await expect(frame).toHaveAttribute("src", url)
  await expect(page.frameLocator(`[data-testid="${ids.previewFrame}"]`).locator("body")).toContainText(marker)
}
