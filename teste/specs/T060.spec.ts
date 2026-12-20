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

test("T060 @P3 — Formularul nesalvat supraviețuiește schimbării secțiunii Settings", async ({ app }, info) => {
  await journey(info, "Schimbarea către General și înapoi păstrează draftul formularului Gemini, fără a-l transforma în conexiune durabilă.", async () => {
    const before = await connectionIds(app)
    await wizard(app)
    await app.page.getByTestId("ai-connection-offer-group-api_key").getByRole("button", { name: "Google Gemini", exact: true }).click()
    const panel = app.page.getByTestId("ai-connection-wizard")
    const another = panel.getByRole("button", { name: /^(Add another account or key|Adaugă alt cont sau altă cheie)$/u })
    if (await another.isVisible()) await another.click()
    await panel.getByLabel(/^(Connection name|Numele conexiunii)$/u).fill("Playlist T060 unsaved draft")
    await app.page.locator("#codevalanche-settings-tab-general").click()
    await app.page.locator("#codevalanche-settings-tab-providers").click()
    await expect(panel).toHaveAttribute("data-step", "connect")
    await expect(panel.getByLabel(/^(Connection name|Numele conexiunii)$/u)).toHaveValue("Playlist T060 unsaved draft")
    await expect(panel.getByLabel(/^(API key|Cheie API)$/u)).toHaveValue("")
    expect(await connectionIds(app)).toEqual(before)
    await app.restart()
    expect(await connectionIds(app)).toEqual(before)
    return "Draftul a fost păstrat între secțiuni, dar nu a fost salvat ca o conexiune."
  })
})
