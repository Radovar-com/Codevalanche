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

test("T043 @P2 — Înapoi din formularul Gemini nu salvează o conexiune", async ({ app }, info) => {
  await journey(info, "Un nume nesalvat dispare la întoarcerea în alegere, fără conexiune nouă nici după restart.", async () => {
    const before = await connectionIds(app)
    await wizard(app)
    await app.page.getByTestId("ai-connection-offer-group-api_key").getByRole("button", { name: "Google Gemini", exact: true }).click()
    const panel = app.page.getByTestId("ai-connection-wizard")
    const another = panel.getByRole("button", { name: /^(Add another account or key|Adaugă alt cont sau altă cheie)$/u })
    if (await another.isVisible()) await another.click()
    await panel.getByLabel(/^(Connection name|Numele conexiunii)$/u).fill("Playlist T043 unsaved")
    await panel.getByRole("button", { name: /^(Back|Înapoi)$/u }).click()
    await expect(panel).toHaveAttribute("data-step", "choose")
    expect(await connectionIds(app)).toEqual(before)
    await app.restart()
    expect(await connectionIds(app)).toEqual(before)
    return "Formularul abandonat nu a produs o conexiune durabilă."
  })
})
