import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { localizedTexts } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium, expect } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheDesktopPluginsRows } from "../../app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

const catalog = {
  id: "example", kind: "plugin", name: "Synthetic", sourceLabel: "Sample", sources: [], sourceUrl: "", verifiedAt: "",
  descriptionKey: "settings.plugins.catalog.codeReview", installKind: "claude-plugin", iconId: "skill",
  installCommand: "private-install-command", installUrl: null, availability: "available", matchedEntryIds: [],
} as const

test("approval is consumed once, cannot cross a refresh and expires even if the click fails", () => {
  const review = () => buildCodevalancheDesktopPluginsRows({
    tab: "plugins", query: "", describeCatalog: key => key,
    snapshot: {
      ok: true, workspaceId: "test", platform: "win32", catalog: [catalog],
      registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [] },
    },
  }).directory[0].installReview
  const first = review()
  const refreshed = review()
  assert.ok(first && refreshed)
  first.confirm(() => {
    assert.equal(refreshed.consume(), false)
    assert.equal(first.consume(), true)
    assert.equal(first.consume(), false)
  })
  assert.throws(() => first.confirm(() => { throw new Error("cancel") }), /cancel/)
  assert.equal(first.consume(), false)
})

test("marketplace install opens access details first, cancellation cannot approve a later click", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "app/studio/settings/_components/CodevalancheVercelSettings": "exports.CodevalancheVercelSettings=()=>null" },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { CodevalancheDesktopSettingsPluginsSection as Plugins } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      installCodevalancheLocalizationSource(async () => ({
        settings: { uiLocale: "ro", timeFormat: "system" }, writable: false
      }))
      const root = createRoot(document.getElementById("root"))
      refreshCodevalancheLocalization().then(() => root.render(<TooltipProvider><Plugins workspaceId="test" fetchImpl={fetch} /></TooltipProvider>))
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ offline: true, viewport: { width: 1060, height: 840 } })
  page.setDefaultTimeout(7500)
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  const posts: unknown[] = []
  const entry = {
    id: "skill:claude-code:example@sample", name: catalog.name, sourceLabel: catalog.sourceLabel, kind: "plugin",
    origin: "claude-code", description: "", iconId: "skill", harnesses: ["claude-code"], harnessManaged: true,
    builtinToolNames: [], enabled: true, effectiveEnabled: true, workspaceOverride: null, mcp: null, pluginDir: null, catalogId: null,
    manifestRevision: "a".repeat(64),
  }
  // A Codex registry entry may match an alias in a Claude marketplace listing.
  const alias = {
    ...entry, id: "skill:codex:alias@sample", name: "Synthetic Alias", origin: "codex", harnesses: ["codex"],
    manifestRevision: undefined,
  }
  await page.route("**/*", route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== "http://settings.test") return route.abort()
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (!url.pathname.endsWith("/plugins")) return route.abort()
    if (request.method() === "POST") posts.push(request.postDataJSON())
    const installed = posts.length > 0
    return route.fulfill({ json: {
      ok: true, workspaceId: "test", platform: "win32",
      registry: { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: installed ? [alias, entry] : [alias] },
      catalog: [installed ? { ...catalog, availability: "installed", matchedEntryIds: [entry.id] } : catalog,
        { ...catalog, id: "alias", name: alias.name, availability: "installed", matchedEntryIds: [alias.id] },
        { ...catalog, id: "another", name: "Other", installKind: "codex-plugin" }],
      ...(installed ? { entryId: entry.id } : {}),
    } })
  })
  await page.goto("http://settings.test/")
  await page.addStyleTag({ content: await motionRegressionCss() })
  await page.addScriptTag({ content: bundle })
  const directory = page.getByTestId("codevalanche-directory-toggle")
  const details = page.getByTestId("codevalanche-plugin-details")
  const preview = details.getByTestId("plugin-access-preview")
  const screenshot = async (label: string) => {
    if (process.env.PLUGIN_ACCESS_PROOF) await page.screenshot({path: process.env.PLUGIN_ACCESS_PROOF + "-" + label + ".png", animations: "disabled"})
  }
  await directory.click()
  await page.getByTestId("codevalanche-plugin-install-example").click()
  await details.waitFor()
  await screenshot("first-click")
  assert.deepEqual(posts, [], "the directory action must not submit an install")
  await expect(preview.locator("dt")).toHaveText(["Instalare în"])
  await expect(preview.locator("dd")).toHaveText(["Claude Code"])
  await expect(preview.locator("p")).toHaveText(["Catalogul nu precizează permisiunile cerute. Verifică sursa înainte de instalare."])
  await expect(preview).toBeInViewport()
  await expect(details).toContainText(catalog.sourceLabel)
  await expect(details).not.toContainText("private-install-command")
  const confirm = details.getByTestId("plugin-review-install")
  await expect(confirm).toBeVisible()
  await details.getByRole("button", { name: "Anulează" }).click()
  await expect(details).toHaveCount(0)
  assert.deepEqual(posts, [])

  await directory.click()
  await page.getByTestId("codevalanche-plugin-install-another").click()
  await expect(preview).toContainText("Codex")
  await expect(preview).not.toContainText("Claude Code")
  await page.keyboard.press("Escape")
  await expect(details).toHaveCount(0)
  assert.deepEqual(posts, [])

  await directory.click()
  await page.getByRole("button", { name: entry.name, exact: true }).click()
  await expect(preview).toContainText("Claude Code")
  assert.deepEqual(posts, [])
  await confirm.click()
  const updateNotice = "Permisiunile actuale sunt necunoscute. Verifică la sursă ce acces se adaugă sau se retrage la actualizare."
  await expect(preview.locator("dt")).toHaveText(["Disponibil în"])
  await expect(preview.locator("dd")).toHaveText(["Claude Code"])
  await expect(preview.locator("p")).toHaveText([updateNotice])
  await expect(details.getByText("Disponibil în", { exact: true })).toHaveCount(1)
  await expect(details).not.toContainText(entry.manifestRevision)
  await expect(confirm).toHaveCount(0)
  await screenshot("installed")
  await page.keyboard.press("Escape")
  await expect(details).toHaveCount(0)
  await page.getByRole("button", { name: alias.name, exact: true }).click()
  await expect(preview.locator("dd")).toHaveText(["Codex"])
  await expect(preview).not.toContainText("Claude Code")
  await expect(preview.locator("p")).toHaveText([updateNotice])
  await expect(confirm).toHaveCount(0)
  await screenshot("alias")
  assert.deepEqual(posts, [{ action: "install_catalog", catalogId: "example", workspaceId: "test" }])
  assert.deepEqual(errors, [])
})

test("each supported locale names unknown access and both update directions", async () => {
  const { CODEVALANCHE_UI_LOCALE_TAGS } = await import("../../lib/localization/codevalancheLocaleCatalog.ts")
  const { pluginAccessCopy } = await import("../../lib/localization/codevalanchePluginAccessCopy.ts")
  assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
  const updates = new Set<string>()
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const labels = pluginAccessCopy(tag)
    assert.ok(labels.update?.trim(), tag)
    updates.add(labels.update)
    assert.equal(new Set([labels.target, labels.notice, labels.update]).size, 3, tag)
    assert.ok(Object.values(labels).every(text => text.trim()), tag)
    const suffix = tag.replace("-", "")
    const resources = { messages: localizedTexts(`${suffix}Settings`) }
    const messages = Object.values(resources)[0] as Record<string, string>
    assert.ok(messages["settings.navigation.unknown"]?.trim(), tag)
    assert.ok(messages["settings.plugins.details.harnesses"]?.trim(), tag)
    assert.ok(messages["settings.plugins.proof.permissions"]?.trim(), tag)
  }
  assert.ok(updates.size >= 18)
})
