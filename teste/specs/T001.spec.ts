import { test, expect } from "../fixtures/installed"
import { composerInput, health, ids, journey } from "../lib/user-journeys"
import { readableAlerts } from "../lib/visible-alerts"

test("T001 @P1 — Acasă este utilizabilă în mai puțin de 5 secunde", async ({ app }, info) => {
  await journey(info, "Acasă este utilizabilă în sub 5 secunde, fără eroare.", async () => {
    const tab = app.page.getByTestId("project-tab-home")
    await expect(tab).toHaveAttribute("aria-selected", "true", { timeout: 15_000 })
    const board = app.page.getByTestId(ids.home)
    await expect(board.or(composerInput(app)).first()).toBeVisible({ timeout: 15_000 })
    if (await board.isVisible()) await board.getByTestId(ids.newProject).click({ trial: true })
    else {
      await expect(composerInput(app)).toBeEnabled()
      await composerInput(app).click({ trial: true })
      await composerInput(app).focus()
      await expect(composerInput(app)).toBeFocused()
    }
    let nativeMs = -1
    await expect.poll(async () => { nativeMs = (await health(app)).homeReadyMs; return typeof nativeMs === "number" && nativeMs >= 0 }, { timeout: 15_000 }).toBe(true)
    expect(nativeMs).toBeLessThan(5000)
    await expect(readableAlerts(app.page)).toHaveCount(0)
    return `Acasă este utilizabilă; aplicația a raportat ${nativeMs} ms, robotul s-a atașat și a verificat în ${Date.now() - app.startedAt} ms.`
  })
})
