import { test, expect } from "../fixtures/installed"
import { journey } from "../lib/user-journeys"
import { readableAlerts } from "../lib/visible-alerts"

test("T024 @P2 — Anunțurile goale nu sunt confundate cu erori vizibile", async ({ app }, info) => {
  await journey(info, "Robotul verifică alertele cu text și nu numără portalul gol de accesibilitate drept eroare.", async () => {
    const empty = await app.page.getByRole("alert").count() - await readableAlerts(app.page).count()
    await expect(readableAlerts(app.page)).toHaveCount(0)
    return `Nu există alerte cu text de eroare; ${empty} regiuni goale de accesibilitate au fost ignorate.`
  })
})
