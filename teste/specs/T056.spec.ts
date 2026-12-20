import { test, expect } from "../fixtures/installed"
import { api, enterGuest, journey, modelsInventory, type JourneyApp } from "../lib/user-journeys"

async function settings(app: JourneyApp, section = "providers") {
  await enterGuest(app)
  await app.page.getByTestId("codevalanche-studio-conversation-sidebar").getByRole("button", { name: /^(Settings|Setări)$/u }).click()
  await app.page.locator("#codevalanche-settings-tab-" + section).click()
}
async function wizard(app: JourneyApp) {
  await settings(app)
  await app.page.getByTestId("settings-ai-add").click()
  await expect(app.page.getByTestId("ai-connection-wizard")).toHaveAttribute("data-step", "choose")
}
async function connectionIds(app: JourneyApp) {
  return (await modelsInventory(app)).entries.map(entry => entry.connectionId).sort()
}

test("T056 @P2 — Importul local refuză extensii diferite de GGUF", async ({ app }, info) => {
  await journey(info, "Calea cu extensie txt produce mesajul explicit GGUF, rămâne editabilă și nu adaugă modele.", async () => {
    const before = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(Array.isArray(before.status?.installedModelIds)).toBe(true)
    expect(Array.isArray(before.importedInstallations)).toBe(true)
    await settings(app, "localAi")
    await app.page.getByTestId("local-ai-open-advanced").click()
    await app.page.getByTestId("local-ai-import-path").fill("C:\\playlist-test-data\\T056-not-a-model.txt")
    await app.page.getByTestId("local-ai-import-label").fill("Playlist T056 invalid import")
    await app.page.getByTestId("local-ai-import-submit").click()
    await expect(app.page.getByTestId("local-ai-section")).toContainText(/Only \.gguf model files can be imported\.|Pot fi importate numai fișiere de model \.gguf\./u)
    await expect(app.page.getByTestId("local-ai-import-path")).toHaveValue("C:\\playlist-test-data\\T056-not-a-model.txt")
    const after = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(after.status.installedModelIds).toEqual(before.status.installedModelIds)
    expect(after.importedInstallations).toEqual(before.importedInstallations)
    return "Validarea extensiei a refuzat importul fără modele suplimentare."
  })
})
