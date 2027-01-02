import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { beginCodevalancheUserBrowserTabDocument, nameCodevalancheUserBrowserTabPage, navigateCodevalancheUserBrowserTab, openCodevalancheUserBrowserTab, updateCodevalancheUserBrowserTabMetadata } = await import("../../app/studio/_components/codevalancheStudioUserBrowserTabsModel.ts")

test("an address typed on the same site keeps the icon WebView2 will not tell again; another site drops it", () => {
  const icon = "data:image/png;base64,iVBORw0KGgo="
  let state = openCodevalancheUserBrowserTab({ tabs: [], activeTabId: null, version: 0 }, { url: "https://shop.test/a" }, () => "t")
  state = updateCodevalancheUserBrowserTabMetadata(state, "t", { title: "Shop", faviconUrl: icon })
  for (const url of ["https://shop.test/b", "https://shop.test/b"]) {
    state = navigateCodevalancheUserBrowserTab(state, "t", url)
    assert.equal(state.tabs[0]!.faviconUrl, icon, url)
    assert.equal(state.tabs[0]!.title, "")
  }
  state = updateCodevalancheUserBrowserTabMetadata(state, "t", { title: "Shop, page b" })
  state = navigateCodevalancheUserBrowserTab(state, "t", "https://shop.test/b")
  assert.equal(state.tabs[0]!.title, "Shop, page b", "Enter on the same address keeps the page's name")
  state = navigateCodevalancheUserBrowserTab(state, "t", "https://other.test/")
  assert.equal(state.tabs[0]!.title, "")
  assert.equal(state.tabs[0]!.faviconUrl, null)
})

test("the page being left never names the tab of the address that was asked for", () => {
  const icon = "data:image/png;base64,iVBORw0KGgo=", first = "https://first.test/", next = "https://next.test/"
  const shown = () => [state.tabs[0]!.title, state.tabs[0]!.faviconUrl]
  const says = (url: string, title: string) => { state = nameCodevalancheUserBrowserTabPage(state, "t", url, { title, faviconUrl: icon }) }
  let state = openCodevalancheUserBrowserTab({ tabs: [], activeTabId: null, version: 0 }, { url: first }, () => "t")
  state = beginCodevalancheUserBrowserTabDocument(state, "t", first)
  says(first, "First")
  assert.deepEqual(shown(), ["First", icon])
  state = navigateCodevalancheUserBrowserTab(state, "t", next)
  says(first, "Next, says the first")
  assert.deepEqual(shown(), ["", null], "until the next page begins")
  state = beginCodevalancheUserBrowserTabDocument(state, "t", next)
  says(first, "A late picture")
  assert.deepEqual(shown(), ["", null], "and after it has")
  says(next, "Next")
  assert.deepEqual(shown(), ["Next", icon])

  // A link: the address follows only when the page is there, its name comes before.
  state = beginCodevalancheUserBrowserTabDocument(state, "t", first)
  says(first, "First again")
  assert.deepEqual(shown(), ["First again", icon])
  state = updateCodevalancheUserBrowserTabMetadata(state, "t", { url: first })
  // An address that was refused: the page that stayed names its tab again.
  state = navigateCodevalancheUserBrowserTab(navigateCodevalancheUserBrowserTab(state, "t", next), "t", first)
  says(first, "Still here")
  assert.deepEqual(shown(), ["Still here", icon])
})
