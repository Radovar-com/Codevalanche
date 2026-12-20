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

test("T054 @P2 — Gemma instalat apare în biblioteca locală după restart", async ({ app }, info) => {
  await journey(info, "Modelul Gemma instalat în profilul de test este numit concret în bibliotecă, fără reinstalare sau selectare în composer.", async () => {
    const payload = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(Array.isArray(payload.status?.catalog), "Răspunsul local trebuie să conțină catalogul observat.").toBe(true)
    const gemma = payload.status.catalog.flatMap((section: { models: { installed: boolean; modelId: string; label: string }[] }) => section.models).find((model: { installed: boolean; modelId: string; label: string }) => model.installed && /gemma/iu.test(model.modelId + " " + model.label))
    test.skip(!gemma, "Așteaptă un model Gemma instalat în profilul creator-desktop-test; proba nu descarcă modele.")
    if (!gemma) throw Error("Modelul Gemma de probă lipsește.")
    await settings(app, "localAi")
    await expect(app.page.getByTestId("local-ai-model-" + gemma.modelId)).toContainText(gemma.label)
    await app.restart()
    const current = await api(app, "/api/codevalanche-desktop/local-ai")
    expect(current.status.installedModelIds).toContain(gemma.modelId)
    await settings(app, "localAi")
    await expect(app.page.getByTestId("local-ai-model-" + gemma.modelId)).toContainText(gemma.label)
    return "Același model Gemma instalat este prezent în biblioteca redeschisă."
  })
})
