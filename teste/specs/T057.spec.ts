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

test("T057 @P2 — Importul local cere calea completă înainte de orice operație", async ({ app }, info) => {
  await journey(info, "Importul fără cale afișează cerința explicită pentru fișier GGUF și nu schimbă registrul de instalări.", async () => {
    const before = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(Array.isArray(before.importedInstallations)).toBe(true)
    expect(Array.isArray(before.status?.installedModelIds)).toBe(true)
    await settings(app, "localAi")
    await app.page.getByTestId("local-ai-open-advanced").click()
    await app.page.getByTestId("local-ai-import-path").fill("")
    await app.page.getByTestId("local-ai-import-submit").click()
    await expect(app.page.getByTestId("local-ai-section")).toContainText(/Enter the full path to a \.gguf model file on this PC\.|Introdu calea completă către un fișier de model \.gguf de pe acest PC\./u)
    const after = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(after.importedInstallations).toEqual(before.importedInstallations)
    expect(after.status.installedModelIds).toEqual(before.status.installedModelIds)
    await expect(app.page.getByTestId("local-ai-import-path")).toBeEditable()
    return "Calea lipsă a fost explicată fără înregistrarea unui model."
  })
})
