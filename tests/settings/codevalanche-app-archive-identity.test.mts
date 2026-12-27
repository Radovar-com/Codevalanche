import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { chromium, expect } from "@playwright/test"
import tailwind from "@tailwindcss/postcss"
import postcss from "postcss"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_TEST_REPO_ROOT } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_RO } from "../helpers/localizedTexts.mts"
import { projectCodevalancheAppArchiveSources, readCodevalancheArchiveExcerpt } from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"
import { buildCodevalancheAppArchiveRows, buildCodevalancheAppArchiveView } from "../../app/studio/settings/_components/codevalancheAppArchiveGroupingModel.ts"

const workspace = { id: "ws-a", name: "Atlas", rootDir: "/synthetic/atlas", removedFromRegistry: false }
const archivedAt = "2026-12-19T13:15:12Z"
const entries = [
  ["a", "Am verificat facturile din decembrie.", "facturi.xlsx"],
  ["b", "Am corectat diacriticele în schița pentru tipar.", "broșură.pdf"],
  ["c", "Am actualizat programul echipei.", "calendar.csv"],
  ["d", "", ""],
].map(([id, lastReplyRecap, file], index) => ({
  workspace, fileNames: file ? [file] : [],
  conversation: {
    id, workspaceId: workspace.id, archived: true, title: "Plan de lucru", lastReplyRecap,
    createdAt: `2026-11-1${index}T08:30:00Z`, updatedAt: archivedAt,
    archiveRecord: { originWorkspaceId: workspace.id, archivedAt },
  },
}))

test("archive searches the displayed identity across fields without matching root paths", () => {
  const rows = buildCodevalancheAppArchiveRows({
    projects: [workspace], sources: projectCodevalancheAppArchiveSources(entries as never), projectlessWorkspaceIds: [],
  })
  const ids = (query: string) => buildCodevalancheAppArchiveView({ rows, query, sortKey: "title", projectFilter: "all" })
    .groups.flatMap(group => group.rows.map(row => row.conversationId))
  assert.deepEqual(ids("schita"), ["b"])
  assert.deepEqual(ids("Atlas   brosura.PDF"), ["b"])
  assert.deepEqual(ids("2026-11-13"), ["d"])
  assert.deepEqual(ids("2026-12-19 calendar"), ["c"])
  assert.deepEqual(ids("synthetic"), [])
})

test("namesakes use their own group, and dates follow the language and time zone", () => {
  const sources = projectCodevalancheAppArchiveSources(entries as never)
  const rows = buildCodevalancheAppArchiveRows({
    projects: [workspace], projectlessWorkspaceIds: [],
    presentation: { locale: "ro", timeFormat: "24-hour", timeZone: "Europe/Helsinki" },
    sources: [...sources, { ...sources[0]!, workspaceId: "other", archiveRecord: null }],
  })
  assert.equal(rows.at(-1)?.namesake, false)
  assert.equal(rows.at(-1)?.restorable, false)
  assert.match(rows[1]!.dateLabel, /15:15:12/)
  assert.match(rows[1]!.createdLabel, /11 nov/)
  const view = buildCodevalancheAppArchiveView({ rows, query: "11 nov. broșură", sortKey: "newest", projectFilter: "all" })
  assert.equal(view.groups[0]?.rows[0]?.namesake, true)
  assert.equal(view.hiddenCount, 4)
})

async function archiveScreen(withSettings = false) {
  const directory = "app/studio/settings/_components/"
  const stubsByModule: Record<string, string> = {
    "lib/localization/codevalancheLocalizationRuntime": `
      const copy=${JSON.stringify(CODEVALANCHE_LOCALE_BUNDLE_RO.messages)};
      const state={presentation:{locale:"ro",timeFormat:"24-hour",timeZone:"UTC"},translator:{t:(key,values={})=>{
        let s=copy[key]||key;
        if(typeof s!=="string")s=s[new Intl.PluralRules("ro").select(values.count)]??s.other;
        for(const [k,v] of Object.entries(values))s=s.replaceAll("{"+k+"}",String(v));
        return s;
      }}};
      exports.useCodevalancheLocalization=exports.getCodevalancheLocalizationSnapshot=exports.getCodevalancheLocalizationServerSnapshot=()=>state;
      exports.useCodevalancheTextDirection=()=>"ltr";`,
  }
  for (const section of withSettings ? [] : ["CodevalancheDesktopSettingsArchiveAutomationSection", "CodevalancheAppRemovedProjectsSection",
    "disk-cleanup/CodevalancheDiskCleanupSection", "storage/CodevalancheStorageSection", "storage/CodevalancheDiskSpaceSection"]) {
    stubsByModule[directory + section] = "exports." + section.split("/").at(-1) + "=()=>null"
  }
  return buildCodevalancheChromiumBundle({
    stubsByModule,
    entry: `import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheAppArchiveSection} from "@/app/studio/settings/_components/CodevalancheAppArchiveSection"
      createRoot(document.querySelector("main")).render(<CodevalancheAppArchiveSection
        workspaces={[${JSON.stringify(workspace)}]} archiveSettings={{autoArchiveInactiveConversations:false,archiveAfterDays:30}} onArchiveSettingsChange={()=>true} />)`,
  })
}

test("archive puts conversations first and keeps keyboard selection across the settings shortcut", async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 710 }, reducedMotion: "reduce" })
    const writes: string[] = []
    await page.route("**/*", route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== "http://archive.test") return route.abort()
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ro"><body><main style="padding:16px"></main></body></html>' })
      if (request.method() !== "GET") writes.push(request.method())
      if (url.pathname.endsWith("/storage/space")) return route.fulfill({ json: {
        ok: true, rows: [{ id: "undo", bytes: 8136000, reclaimableBytes: 123000 },
          { id: "journals", bytes: 0, reclaimableBytes: 0 }, { id: "worktrees", bytes: 0, reclaimableBytes: 0 }],
      } })
      return route.fulfill({ json: { ok: true, entries, failedWorkspaceIds: [], nextCursor: null, removed: [], enabled: false } })
    })
    await page.goto("http://archive.test/")
    const file = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const source = readFileSync(file, "utf8") + '\n@source "../components/ui";\n@source "../lib/ui";\n@source "./studio/settings/_components";'
    await page.addStyleTag({ content: (await postcss([tailwind({ optimize: false })]).process(source, { from: file })).css })
    await page.addScriptTag({ content: await archiveScreen(true) })
    const first = page.getByRole("article").first()
    await expect(first).toBeInViewport()
    await first.getByRole("checkbox").press("Space")
    await expect(first).toHaveAttribute("data-selected", "true")
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const settings = page.getByRole("heading", { name: /Arhivare automată.*Stocare/ })
    const open = page.getByRole("button", { name: /Setări.*Arhivare automată.*Stocare/ })
    await expect(page.getByTestId("codevalanche-storage-settings-row")).toBeHidden()
    await open.press("Enter")
    await expect(settings).toBeFocused()
    await expect(page.getByRole("article")).toHaveCount(0)
    const clearDisk = page.getByTestId("disk-space-delete")
    await expect(clearDisk).toHaveAccessibleName(/Șterge.*anulare/)
    await clearDisk.press("Enter")
    await expect(clearDisk).toHaveText(String(CODEVALANCHE_LOCALE_BUNDLE_RO.messages["settings.diskSpace.confirmDelete"]))
    const back = page.getByRole("button", { name: /Înapoi.*Conversații arhivate/ })
    await back.press("Enter")
    const title = page.getByRole("heading", { name: "Conversații arhivate", level: 2 })
    await expect(title).toBeFocused()
    await expect(first.getByRole("checkbox")).toBeChecked()
    await open.press("Enter")
    await expect(clearDisk).toHaveAccessibleName(/Șterge.*anulare/)
    await back.press("Enter")
    await expect(title).toBeFocused()
    await page.getByRole("button", { name: "Deselectează" }).press("Space")
    await expect(title).toBeFocused()
    await expect(first.getByRole("checkbox")).not.toBeChecked()
    assert.deepEqual(writes, [])
  } finally { await browser.close() }
})

test("Chromium restores only the selected namesake after a search, then restores one directly", async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 680 } })
    const requests: string[] = []
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", route => {
      const request = route.request()
      const { pathname } = new URL(request.url())
      if (pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ro"><body><main style="padding:24px"></main></body></html>' })
      requests.push(request.method() + " " + pathname)
      if (request.method() === "PATCH") {
        assert.deepEqual(request.postDataJSON(), { archived: false })
        const match = entries.find(entry => entry.conversation.id === pathname.split("/").at(-1))
        return route.fulfill({ json: { ok: true, conversation: { ...match?.conversation, archived: false } } })
      }
      return route.fulfill({ json: { ok: true, entries, failedWorkspaceIds: [], nextCursor: null } })
    })
    await page.goto("http://archive.test/")
    const file = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const source = readFileSync(file, "utf8") + '\n@source "../components/ui";\n@source "../lib/ui";\n@source "./studio/settings/_components/CodevalancheAppArchiveSection.tsx";'
    const css = await postcss([tailwind({ optimize: false })]).process(source, { from: file })
    await page.addStyleTag({ content: css.css })
    await page.addScriptTag({ content: await archiveScreen() })
    const rows = page.getByRole("article")
    const capture = async (label: string) => {
      if (process.env.ARCHIVE_PROOF) await page.screenshot({ path: process.env.ARCHIVE_PROOF + "-" + label + ".png", animations: "disabled", fullPage: true })
    }
    await expect(rows).toHaveCount(4)
    // The four articles can exist before content-visibility renders their text.
    await expect(rows.filter({ hasText: "broșură.pdf" })).toContainText("broșură.pdf", { useInnerText: true })
    await capture("list")
    assert.match(await rows.allInnerTexts().then(text => text.join(" ")), /broșură.pdf/)
    const search = page.getByRole("searchbox")
    const target = page.getByRole("checkbox", { name: /broșură.pdf/ })
    await target.check()
    await search.fill("facturi")
    await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0)
    await search.fill("atlas schita")
    await expect(rows).toHaveCount(1)
    await target.check()
    await search.fill("brosura.pdf")
    await expect(target).toBeChecked()
    await capture("selected")
    await page.getByRole("button", { name: "Dezarhivează selecția" }).click()
    await expect(rows).toHaveCount(0)
    await search.fill("")
    await expect(rows).toHaveCount(3)
    await expect(target).toHaveCount(0)
    await page.setViewportSize({ width: 415, height: 700 })
    await capture("narrow")
    await rows.filter({ hasText: "calendar.csv" }).getByRole("button", { name: /Dezarhivează/ }).click()
    await expect(rows).toHaveCount(2)
    assert.deepEqual(requests, [
      "GET /api/codevalanche-desktop/archive/conversations",
      "PATCH /api/codevalanche/workspaces/ws-a/conversations/b",
      "PATCH /api/codevalanche/workspaces/ws-a/conversations/c",
    ])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})

test("archive excerpts are bounded and reject a different project, origin or archive state", async () => {
  const ref = { workspaceId: "ws-a", conversationId: "alpha" }
  const item = { kind: "user", id: "message:imported-1", origin: { taskId: "alpha" }, body: "🚀".repeat(200) }
  const report = { workspaceId: "ws-a", entries: [item] }
  const slice = { selectedConversationId: "alpha", selectedConversationArchived: true, conversationReport: report }
  const read = (value: unknown) => readCodevalancheArchiveExcerpt(ref, async () => Response.json({ ok: true, slice: value }))
  assert.equal(await read(slice), "🚀".repeat(160))
  assert.equal(await read({ ...slice, selectedConversationArchived: false }), null)
  assert.equal(await read({ ...slice, conversationReport: { ...report, workspaceId: "elsewhere" } }), null)
  for (const invalid of [{ ...item, origin: {taskId: "other"} }, { ...item, kind: "system" }, { ...item, id: "activity:1" }]) {
    assert.equal(await read({ ...slice, conversationReport: { ...report, entries: [invalid] } }), null)
  }
  assert.equal(await readCodevalancheArchiveExcerpt(ref, async () => new Response(null, {status: 403})), null)
})

test("Chromium reads a namesake only on request, refuses another thread and restores by identity", async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 640 }, reducedMotion: "reduce" })
    const requests: string[] = []
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    const twins = ["alpha", "beta"].map(id => ({
      workspace, conversation: { ...entries[3]!.conversation, id, createdAt: archivedAt },
    }))
    await page.route("**/*", route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="ro"><body><main style="padding:24px"></main></body></html>' })
      requests.push(req.method() + " " + url.pathname + url.search)
      if (url.pathname === "/api/codevalanche-desktop/archive/conversations")
        return route.fulfill({ json: { ok: true, entries: twins, failedWorkspaceIds: [], nextCursor: null } })
      if (url.pathname === "/api/codevalanche/workspaces/ws-a/conversation") {
        const id = url.searchParams.get("conversationId")
        assert.equal(url.searchParams.get("limit"), "2")
        assert.equal(url.searchParams.get("slice"), "1")
        const wrong = requests.length === 2
        return route.fulfill({ json: { ok: true, slice: {
          selectedConversationId: wrong ? "beta" : id, selectedConversationArchived: true,
          conversationReport: { workspaceId: "ws-a", entries: [
            { id: "message:imported-1", kind: "user", origin: {taskId: id}, body: wrong ? "Private" : id === "alpha" ? "Mere roșii" : "Pere galbene" },
            { id: "activity:1", kind: "agent", body: "Private" },
          ] },
        } } })
      }
      assert.equal(req.method(), "PATCH")
      assert.equal(url.pathname, "/api/codevalanche/workspaces/ws-a/conversations/beta")
      assert.deepEqual(req.postDataJSON(), { archived: false })
      return route.fulfill({ json: { ok: true, conversation: { ...twins[1]!.conversation, archived: false } } })
    })
    await page.goto("http://archive.test/")
    const file = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const source = readFileSync(file, "utf8") + '\n@source "../components/ui";\n@source "../lib/ui";\n@source "./studio/settings/_components/CodevalancheAppArchiveSection.tsx";'
    await page.addStyleTag({ content: (await postcss([tailwind({ optimize: false })]).process(source, { from: file })).css })
    await page.addScriptTag({ content: await archiveScreen() })
    const rows = page.getByRole("article")
    await expect(rows).toHaveCount(2)
    assert.equal(requests.length, 1)
    const preview = page.getByRole("button", { name: /Vezi un fragment/ })
    await expect(preview).toHaveCount(2)
    await preview.first().click()
    await expect(page.getByText("Fragment indisponibil")).toBeVisible()
    await expect(page.getByText("Private")).toHaveCount(0)
    await preview.first().click()
    await expect(page.getByText("Mere roșii")).toBeVisible()
    await preview.click()
    await expect(page.getByText("Pere galbene")).toBeVisible()
    await page.getByRole("searchbox").fill("pere")
    await expect(rows).toHaveCount(1)
    await page.getByRole("checkbox", { name: /Pere galbene/ }).check()
    await page.getByRole("searchbox").fill("")
    await expect(rows).toHaveCount(2)
    await expect(page.getByRole("checkbox", { name: /Pere galbene/ })).toBeChecked()
    if (process.env.ARCHIVE_PROOF) await page.screenshot({ path: process.env.ARCHIVE_PROOF + "-twins.png", fullPage: true })
    await page.getByRole("button", { name: "Dezarhivează selecția" }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText("Mere roșii")
    assert.equal(requests.length, 5)
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
