import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { navigateCodevalancheUserBrowserTab, openCodevalancheUserBrowserTab, updateCodevalancheUserBrowserTabMetadata } = await import("../../app/studio/_components/codevalancheStudioUserBrowserTabsModel.ts")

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
