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

test("T045 @P2 — Conexiunea Gemini dedicată își păstrează dovada după restart", async ({ app }, info) => {
  await journey(info, "Conexiunea API dedicată păstrează credentialul salvat și dovada verificării pentru aceeași instanță după restart.", async () => {
    const entries = (await modelsInventory(app)).entries
    const dedicated = entries.find(entry => entry.kind === "api_key" && entry.driverId === "gemini" && entry.label === "Playlist dedicated Gemini")
    test.skip(!dedicated, "Așteaptă o conexiune Gemini dedicată deja pregătită în profilul de test; inputul secret nu are canal sigur cu trace/video active.")
    if (!dedicated) throw Error("Precondiția conexiunii dedicate nu a fost îndeplinită.")
    expect(dedicated.stateVector.credential.saved.state).toBe("saved")
    expect(dedicated.verification?.receipt.state).toBe("verified")
    expect(dedicated.verification?.descriptiveVerificationContext.connectionId).toBe(dedicated.connectionId)
    await settings(app)
    await app.page.getByTestId("ai-connections-nav").locator("button[data-connection-id=" + JSON.stringify(dedicated.connectionId) + "]").click()
    await expect(app.page.getByTestId("ai-connection-details").getByRole("heading", { level: 2 })).toHaveText("Playlist dedicated Gemini")
    await expect(app.page.getByTestId("ai-connection-details").getByTestId("ai-connection-state")).toHaveText(/^(Connected|Conectat)$/u)
    await app.restart()
    const persisted = (await modelsInventory(app)).entries.find(entry => entry.connectionId === dedicated.connectionId)
    expect(persisted?.label).toBe("Playlist dedicated Gemini")
    expect(persisted?.stateVector.credential.saved.state).toBe("saved")
    expect(persisted?.verification?.receipt.state).toBe("verified")
    expect(persisted?.verification?.descriptiveVerificationContext.configRevision).toBe(persisted?.configurationRevision)
    return "Conexiunea API dedicată și dovada sa au supraviețuit restartului."
  })
})
