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

test("T059 @P2 — O valoare demonstrativă nerecunoscută nu poate fi salvată prin paste key", async ({ app }, info) => {
  await journey(info, "Textul deliberat fals produce mesajul de format necunoscut, fără buton Save sau conexiune nouă.", async () => {
    const before = await connectionIds(app)
    await wizard(app)
    const form = app.page.getByTestId("ai-connection-paste-key")
    // Public, deliberately invalid test text; this is never a credential.
    await form.locator('input[type="password"]').fill("PLAYLIST_T059_NOT_A_SECRET_OR_API_KEY")
    await expect(form.getByRole("status")).toHaveText(/We can't tell which provider this key is for\. Choose it from the list below|Nu putem identifica furnizorul acestei chei/u)
    await expect(form.getByRole("button", { name: /^(Save|Salvează)$/u })).toHaveCount(0)
    expect(await connectionIds(app)).toEqual(before)
    await app.restart()
    expect(await connectionIds(app)).toEqual(before)
    return "Formatul nerecunoscut a rămas nesalvat, fără conexiuni suplimentare."
  })
})
