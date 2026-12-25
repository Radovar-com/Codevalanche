import { expect, test } from "@playwright/test"

import { getEnvironment } from "../../lib/config/environment.ts"

// A question ZCode asked without words: the Vitrina card shows the localized sentence,
// never a raw key or an empty heading, in both themes. CODEVALANCHE_CAPTURE_DIR saves PNGs.
const LOCALES = [["en", "en-US", "The agent asked a question without wording it."], ["ro", "ro-RO", "Agentul a pus o întrebare fără să o formuleze."]] as const

// A browser build other than the pinned one (a capture machine): CODEVALANCHE_CAPTURE_BROWSER.
const captureBrowser = getEnvironment().CODEVALANCHE_CAPTURE_BROWSER
if (captureBrowser) test.use({ launchOptions: { executablePath: captureBrowser } })

for (const [tag, browserLocale, words] of LOCALES) {
  for (const scheme of ["light", "dark"] as const) {
    test.describe(`${tag} ${scheme}`, () => {
      test.use({ locale: browserLocale, viewport: { width: 1280, height: 900 } })
      test(`the unworded question card reads in ${tag}, ${scheme} theme`, async ({ page }) => {
        // The dev server compiles the Vitrina on first use, as for vitrina.spec.ts.
        test.setTimeout(120_000)
        await page.emulateMedia({ colorScheme: scheme })
        await page.goto("/studio/vitrina#conversation-components")
        // A language's words load on its first use, which a cold dev server compiles first.
        await expect(page.locator("html")).toHaveAttribute("data-codevalanche-locale", tag, { timeout: 60_000 })
        const header = page.getByTestId("vitrina-header")
        await header.getByRole("button", { name: scheme === "dark" ? /^(Dark|Întunecat)/ : /^(Light|Luminos)/ }).first().click()
        await expect(page.locator("html")).toHaveAttribute("data-theme-variant", scheme)
        const card = page.getByTestId("vitrina-question-unworded")
        await card.scrollIntoViewIfNeeded()
        await expect(card).toContainText(words)
        await expect(card).not.toContainText("studio.")
        const dir = getEnvironment().CODEVALANCHE_CAPTURE_DIR
        if (dir) await card.screenshot({ path: `${dir}/intrebare-fara-text-${tag}-${scheme}.png` })
      })
    })
  }
}
