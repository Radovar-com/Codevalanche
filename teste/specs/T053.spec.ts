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

test("T053 @P2 — LM Studio refuză o adresă externă fără să o salveze", async ({ app }, info) => {
  await journey(info, "Un URL non-loopback afișează eroarea operației și nu creează o conexiune sau un override de endpoint.", async () => {
    const before = await connectionIds(app)
    const settingsBefore = (await api(app, "/api/codevalanche-desktop/settings")).settings.providers
    test.skip((await modelsInventory(app)).entries.some(entry => entry.kind === "local" && entry.driverId === "lmstudio"), "Necesită un slot LM Studio neconfigurat în profilul de test.")
    await wizard(app)
    await app.page.getByTestId("ai-connection-offer-group-local").getByRole("button", { name: "LM Studio Local", exact: true }).click()
    const panel = app.page.getByTestId("ai-connection-wizard")
    await panel.getByLabel(/^(Local server address|Adresa serverului local)$/u).fill("https://example.invalid/v1")
    await panel.getByRole("button", { name: /^(Save|Salvează)$/u, exact: true }).click()
    await expect(panel.getByRole("alert")).toContainText(/could not|failed|nu a putut|eșuat/iu)
    await expect(panel).toHaveAttribute("data-step", "connect")
    expect(await connectionIds(app)).toEqual(before)
    expect((await api(app, "/api/codevalanche-desktop/settings")).settings.providers).toEqual(settingsBefore)
    return "Adresa externă a fost refuzată fără modificarea setărilor locale."
  })
})
