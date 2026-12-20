import { test, expect } from "../fixtures/installed"
import { health, home, ids, journey } from "../lib/user-journeys"

test("T016 @P2 — Oprirea forțată este anormală și instanța de test se recuperează", async ({ app }, info) => {
  await journey(info, "Oprirea forțată a instanței deținute este refuzată drept Close reușit, iar profilul de test poate fi redeschis.", async () => {
    await health(app)
    await expect(app.page.getByTestId(ids.sidebar)).toBeVisible()
    await app.terminateForTest()
    await expect(app.waitForExit(15_000)).rejects.toThrow(/anormal/u)
    expect(app.isRunning()).toBe(false)
    await app.recoverAfterCrash()
    const recovered = await health(app)
    expect(recovered.started).toBe(true)
    expect(recovered.pid).toBe(app.pid)
    await expect(app.page.getByTestId(ids.guest)).not.toBeVisible()
    await expect(app.page.getByTestId(ids.sidebar)).toBeVisible({ timeout: 30_000 })
    await home(app)
    await app.page.getByTestId(ids.homeProjects).click({ trial: true })
    return "Instanța de test oprită forțat a fost semnalată ca anormală; noul proces a confirmat profilul deținut și interfața este din nou utilizabilă."
  })
})
