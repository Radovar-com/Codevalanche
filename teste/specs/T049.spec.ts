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

test("T049 @P2 — Alt+Sus reordonează favoritele durabil", async ({ app }, info) => {
  await journey(info, "Mutarea cu tastatura schimbă ordinea exactă a sloturilor și păstrează modelele după restart.", async () => {
    await openFavorites(app)
    await addFavorite(app)
    const second = await addFavorite(app)
    const before = await favorites(app)
    const index = before.findIndex(item => item.id === second.id)
    expect(index).toBeGreaterThan(0)
    const expected = [...before]
    expected.splice(index, 1); expected.splice(index - 1, 0, second)
    const grip = app.page.getByTestId("codevalanche-model-favorite-card-" + second.id).getByRole("button", { name: /^(Reorder |Reordonează )/u })
    await grip.focus()
    await grip.press("Alt+ArrowUp")
    await expect.poll(() => favorites(app)).toEqual(expected)
    const cards = app.page.getByTestId("codevalanche-model-favorites").locator('[data-testid^="codevalanche-model-favorite-card-"]')
    await expect(cards.nth(index - 1)).toHaveAttribute("data-testid", "codevalanche-model-favorite-card-" + second.id)
    await app.restart()
    expect(await favorites(app)).toEqual(expected)
    return "Ordinea obținută prin tastatură este aceeași în UI și după restart."
  })
})
