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

test("T041 @P2 — Fiecare cont oficial deschide detaliile proprii", async ({ app }, info) => {
  await journey(info, "Codex și Claude au pagini distincte, nume concrete și identitatea aceleiași conexiuni după restart.", async () => {
    await settings(app)
    const accounts = (await modelsInventory(app)).entries.filter(entry => entry.kind === "native_account" && ["codex", "anthropic-cli"].includes(entry.driverId))
    expect(accounts).toHaveLength(2)
    for (const account of accounts) {
      const row = app.page.getByTestId("ai-connections-nav").locator("button[data-connection-id=" + JSON.stringify(account.connectionId) + "]")
      await row.click()
      await expect(row).toHaveAttribute("aria-current", "page")
      const details = app.page.getByTestId("ai-connection-details")
      await expect(details).toHaveAttribute("data-connection-id", account.connectionId)
      await expect(details.getByRole("heading", { level: 2 })).toContainText(account.driverId === "codex" ? "Codex" : "Claude")
      // observe discovers an official CLI; authentication is a separate axis.
      // Do not claim sign-in unless this exact connection has authenticated evidence.
      const signedIn = /^(Signed in|Autentificat)$/u
      if (account.stateVector.auth.state === "authenticated") await expect(details.getByTestId("ai-connection-state")).toHaveText(signedIn)
      else await expect(details.getByTestId("ai-connection-state")).not.toHaveText(signedIn)
    }
    const identity = (entries: typeof accounts) => entries.map(entry => ({ id: entry.connectionId, driver: entry.driverId,
      harness: entry.harnessId, method: entry.method, label: entry.label })).sort((left, right) => left.id.localeCompare(right.id))
    const before = identity(accounts)
    await app.restart()
    expect(identity((await modelsInventory(app)).entries.filter(entry => entry.kind === "native_account" && ["codex", "anthropic-cli"].includes(entry.driverId)))).toEqual(before)
    return "Ambele pagini și identitățile conturilor oficiale au fost verificate."
  })
})
