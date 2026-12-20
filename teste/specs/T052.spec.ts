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

test("T052 @P2 — Adresa LM Studio se salvează ca server local", async ({ app }, info) => {
  await journey(info, "Adresa loopback și numele LM Studio sunt salvate ca o singură conexiune locală și rezistă restartului.", async () => {
    await wizard(app)
    await app.page.getByTestId("ai-connection-offer-group-local").getByRole("button", { name: "LM Studio Local", exact: true }).click()
    const panel = app.page.getByTestId("ai-connection-wizard")
    const existing = (await modelsInventory(app)).entries.filter(entry => entry.kind === "local" && entry.driverId === "lmstudio")
    test.skip(existing.length > 0, "Necesită profil de test fără slot LM Studio configurat; nu suprascrie o conexiune existentă.")
    await panel.getByLabel(/^(Connection name|Numele conexiunii)$/u).fill("Playlist T052 LM Studio")
    await panel.getByLabel(/^(Local server address|Adresa serverului local)$/u).fill("http://127.0.0.1:1234/v1")
    await panel.getByRole("button", { name: /^(Save|Salvează)$/u, exact: true }).click()
    await expect.poll(async () => (await modelsInventory(app)).entries.filter(entry => entry.kind === "local" && entry.driverId === "lmstudio" && entry.label === "Playlist T052 LM Studio").length).toBe(1)
    const provider = (await api(app, "/api/codevalanche-desktop/settings")).settings.providers.find((row: { providerId: string }) => row.providerId === "lmstudio")
    expect(provider.enabled).toBe(true)
    expect(provider.baseUrlOverride).toBe("http://127.0.0.1:1234/v1")
    await app.restart()
    const persisted = (await api(app, "/api/codevalanche-desktop/settings")).settings.providers.find((row: { providerId: string }) => row.providerId === "lmstudio")
    expect(persisted.enabled).toBe(true)
    expect(persisted.baseUrlOverride).toBe("http://127.0.0.1:1234/v1")
    expect((await modelsInventory(app)).entries.filter(entry => entry.driverId === "lmstudio" && entry.label === "Playlist T052 LM Studio")).toHaveLength(1)
    return "Slotul LM Studio păstrează adresa locală și numele după restart."
  })
})
