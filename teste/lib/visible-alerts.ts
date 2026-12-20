import type { Page } from "@playwright/test"

/** An empty live region is not a readable error; every alert with text remains in the verdict. */
export function readableAlerts(page: Page) {
  return page.getByRole("alert").filter({ hasText: /\S/u })
}
