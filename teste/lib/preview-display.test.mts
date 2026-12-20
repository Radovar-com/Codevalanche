import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { expectManagedPreview } from "./preview-display.ts"

test("T040: an already visible Preview is verified without Home, pane clicks or keyboard toggles", async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = "http://127.0.0.1:43140/"
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "PLAYLIST_SERVER_T040" }))
  await page.setContent(`<button data-testid="codevalanche-pane-bar-browser" aria-pressed="true" onclick="document.body.dataset.clicked='true'">Browser</button><iframe data-testid="playlist-preview-frame" src="${url}"></iframe>`)
  await expectManagedPreview(page, url, "PLAYLIST_SERVER_T040")
  assert.equal(await page.locator("body").getAttribute("data-clicked"), null)
})

test("T040: a closed Browser pane opens through its real button, then the existing Home Preview row", async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = "http://127.0.0.1:43140/"
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "PLAYLIST_SERVER_T040" }))
  await page.setContent(`<button data-testid="codevalanche-pane-bar-browser" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');document.getElementById('pane').hidden=false">Browser</button><div id="pane" hidden><button data-testid="codevalanche-browser-home-preview-row" onclick="this.hidden=true;document.querySelector('iframe').hidden=false">Preview</button><iframe hidden data-testid="playlist-preview-frame" src="${url}"></iframe></div>`)
  await expectManagedPreview(page, url, "PLAYLIST_SERVER_T040")
  assert.equal(await page.getByTestId("codevalanche-pane-bar-browser").getAttribute("aria-pressed"), "true")
})

test("T040: an existing Preview tab is selected by its canonical URL without inventing a tab ID", async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = "http://127.0.0.1:43140/"
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "PLAYLIST_SERVER_T040" }))
  await page.setContent(`<button data-testid="codevalanche-pane-bar-browser" aria-pressed="true" onclick="document.body.dataset.toggled='true'">Browser</button><div data-testid="codevalanche-browser-tab"><button data-native-tab-id="actual-tab-from-ui" title="${url}" onclick="document.querySelector('iframe').hidden=false">Workspace preview</button></div><iframe hidden data-testid="playlist-preview-frame" src="${url}"></iframe>`)
  await expectManagedPreview(page, url, "PLAYLIST_SERVER_T040")
  assert.equal(await page.locator("body").getAttribute("data-toggled"), null)
})

test("T007: Preview arriving after the pane check is verified without waiting for a Home row", async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const url = "http://127.0.0.1:43140/"
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "PLAYLIST_SERVER_T007" }))
  await page.setContent(`<button data-testid="codevalanche-pane-bar-browser" aria-pressed="true">Browser</button><iframe hidden data-testid="playlist-preview-frame" src="${url}"></iframe><script>setTimeout(() => document.querySelector('iframe').hidden=false, 150)</script>`)
  await expectManagedPreview(page, url, "PLAYLIST_SERVER_T007")
})
