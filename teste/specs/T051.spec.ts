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
type Favorite = { id: string; modelId: string; harnessId?: string }
async function favorites(app: JourneyApp): Promise<Favorite[]> {
  return (await api(app, "/api/codevalanche-desktop/settings")).settings.modelFavorites.items
}
async function openFavorites(app: JourneyApp) {
  await settings(app)
  await app.page.getByTestId("settings-ai-row-favorites").click()
  await expect(app.page.getByTestId("codevalanche-model-favorites")).toHaveAttribute("aria-busy", "false")
}
async function addFavorite(app: JourneyApp) {
  const before = await favorites(app)
  expect(before.length, "Profilul probei trebuie să aibă un loc liber.").toBeLessThan(6)
  await app.page.getByTestId("codevalanche-model-favorite-add").click()
  const option = app.page.getByTestId("codevalanche-model-favorite-menu-list").getByRole("menuitemradio").first()
  await expect(option, "Catalogul real trebuie să ofere un model selectabil.").toBeVisible()
  const label = (await option.innerText()).split("\n")[0]!.trim()
  expect(label.length).toBeGreaterThan(0)
  await option.click()
  await expect.poll(async () => (await favorites(app)).length).toBe(before.length + 1)
  const after = await favorites(app)
  const added = after.filter(item => !before.some(previous => previous.id === item.id))
  expect(added).toHaveLength(1)
  await expect(app.page.getByTestId("codevalanche-model-favorite-card-" + added[0]!.id)).toContainText(label)
  return added[0]!
}

test("T051 @P3 — Căutarea fără rezultat în favorite nu modifică preferințele", async ({ app }, info) => {
  await journey(info, "Un termen absent produce mesajul fără modele; ștergerea lui readuce opțiunile reale fără salvare.", async () => {
    await openFavorites(app)
    const before = await favorites(app)
    await app.page.getByTestId("codevalanche-model-favorite-add").click()
    const search = app.page.getByRole("searchbox", { name: /^(Search models…|Caută modele…)$/u })
    const list = app.page.getByTestId("codevalanche-model-favorite-menu-list")
    await expect(list.getByRole("menuitemradio").first()).toBeVisible()
    await search.fill("PLAYLIST_T051_NO_SUCH_MODEL_7f42")
    await expect(list.getByRole("menuitemradio")).toHaveCount(0)
    await expect(list).toHaveText(/^(No models found\.|Niciun model găsit\.)$/u)
    await search.fill("")
    await expect(list.getByRole("menuitemradio").first()).toBeVisible()
    await search.press("Escape")
    expect(await favorites(app)).toEqual(before)
    return "Căutarea și revenirea la catalog nu au mutat preferințele."
  })
})
