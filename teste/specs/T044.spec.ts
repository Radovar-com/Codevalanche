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

test("T044 @P2 — Cheia Gemini goală blochează salvarea", async ({ app }, info) => {
  await journey(info, "Câmpul required al cheii API rămâne invalid și nu apare o conexiune incompletă.", async () => {
    const before = await connectionIds(app)
    await wizard(app)
    await app.page.getByTestId("ai-connection-offer-group-api_key").getByRole("button", { name: "Google Gemini", exact: true }).click()
    const panel = app.page.getByTestId("ai-connection-wizard")
    const another = panel.getByRole("button", { name: /^(Add another account or key|Adaugă alt cont sau altă cheie)$/u })
    if (await another.isVisible()) await another.click()
    await panel.getByLabel(/^(Connection name|Numele conexiunii)$/u).fill("Playlist T044 empty key")
    const key = panel.getByLabel(/^(API key|Cheie API)$/u)
    await expect(key).toHaveValue("")
    await panel.getByRole("button", { name: /^(Save|Salvează)$/u, exact: true }).click()
    expect(await key.evaluate(element => (element as HTMLInputElement).validity.valueMissing)).toBe(true)
    await expect(panel).toHaveAttribute("data-step", "connect")
    expect(await connectionIds(app)).toEqual(before)
    await app.restart()
    expect(await connectionIds(app)).toEqual(before)
    return "Salvarea fără cheie a fost refuzată și nu a lăsat duplicate."
  })
})
