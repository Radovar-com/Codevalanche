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

test("T055 @P2 — Gemini CLI își păstrează pagina și metadatele observabile", async ({ app }, info) => {
  await journey(info, "Conexiunea Gemini CLI dedicată păstrează identitatea și metadatele auth/install unknown după restart; eticheta publicată este Neautentificat, fără confirmarea autentificării live.", async () => {
    const gemini = (await modelsInventory(app)).entries.find(entry => entry.harnessId === "gemini-cli" && entry.kind === "native_account" && entry.label === "Playlist dedicated Gemini CLI")
    test.skip(!gemini, "Așteaptă Gemini CLI dedicat în profilul test, numit Playlist dedicated Gemini CLI; nu pornește sign-in sau instalări.")
    if (!gemini) throw Error("Conexiunea Gemini CLI de probă lipsește.")
    // Native Gemini metadata has no supported authentication observation route.
    // The primary UI label is a projection of unknown auth/install, not a CLI login verdict.
    expect(gemini.stateVector.auth.state).toBe("unknown")
    expect(gemini.stateVector.install.state).toBe("unknown")
    expect(gemini.managedConfiguration?.revision).toEqual(expect.any(Number))
    await settings(app)
    await app.page.getByTestId("ai-connections-nav").locator("button[data-connection-id=" + JSON.stringify(gemini.connectionId) + "]").click()
    const details = app.page.getByTestId("ai-connection-details")
    await expect(details).toHaveAttribute("data-connection-id", gemini.connectionId)
    await expect(details.getByRole("heading", { level: 2 })).toHaveText("Playlist dedicated Gemini CLI")
    await expect(details.getByTestId("ai-connection-state")).toHaveText(/^(Not signed in|Neautentificat)$/u)
    await app.restart()
    const persisted = (await modelsInventory(app)).entries.find(entry => entry.connectionId === gemini.connectionId)
    expect(persisted?.connectionId).toBe(gemini.connectionId)
    expect(persisted?.driverId).toBe("gemini")
    expect(persisted?.harnessId).toBe("gemini-cli")
    expect(persisted?.label).toBe("Playlist dedicated Gemini CLI")
    expect(persisted?.configurationRevision).toBe(gemini.configurationRevision)
    expect(persisted?.managedConfiguration?.revision).toBe(gemini.managedConfiguration?.revision)
    expect(persisted?.stateVector.auth.state).toBe("unknown")
    expect(persisted?.stateVector.install.state).toBe("unknown")
    await settings(app)
    await app.page.getByTestId("ai-connections-nav").locator("button[data-connection-id=" + JSON.stringify(gemini.connectionId) + "]").click()
    await expect(app.page.getByTestId("ai-connection-details")).toHaveAttribute("data-connection-id", gemini.connectionId)
    await expect(app.page.getByTestId("ai-connection-details").getByTestId("ai-connection-state")).toHaveText(/^(Not signed in|Neautentificat)$/u)
    return "Pagina, identitatea și metadatele Gemini CLI au persistat; autentificarea live nu a fost verificată."
  })
})
