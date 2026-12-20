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

test("T042 @P2 — Căutarea Gemini filtrează ofertele fără să creeze conexiuni", async ({ app }, info) => {
  await journey(info, "Căutarea restrânge ofertele API la Google Gemini; inventarul conexiunilor rămâne identic.", async () => {
    const before = await connectionIds(app)
    await wizard(app)
    await app.page.getByTestId("ai-connection-wizard").getByRole("searchbox", { name: /^(Search connections|Caută conexiuni)$/u }).fill("Gemini")
    const group = app.page.getByTestId("ai-connection-offer-group-api_key")
    await expect(group.getByRole("button")).toHaveCount(1)
    await expect(group.getByRole("button")).toHaveAccessibleName("Google Gemini")
    expect(await connectionIds(app)).toEqual(before)
    return "Căutarea a afișat exclusiv oferta API Google Gemini fără mutații."
  })
})
